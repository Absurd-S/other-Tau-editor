use shiguredo_mp4::boxes::SampleEntry;
use shiguredo_mp4::demux::{
    Fmp4FileDemuxer, Input, Mp4FileDemuxer, Mp4FileKind, Mp4FileKindDetector,
};
use shiguredo_mp4::mux::{Mp4FileMuxer, Sample as MuxSample};
use shiguredo_mp4::TrackKind;
use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::num::NonZeroU32;
use std::path::Path;

const STREAM_COPY_BUF: usize = 64 * 1024;
const MAX_FRAGMENT: usize = 16 * 1024 * 1024;
const MAX_SAMPLES: u64 = 1_000_000;
const MAX_PRIMING_OFFSET_MS: u64 = 120;

#[derive(Default)]
struct Budget {
    boxes: u64,
    samples: u64,
    metadata: u64,
    mvhd_timescale: u32,
    mdhd_timescale: u32,
    pending_elst: Vec<(u64, u64)>,
}

fn read_timescale(file: &mut File, body: u64, end: u64) -> Result<u32, String> {
    if body + 4 > end {
        return Err("MEDIA_MUX_TRUNCATED".into());
    }
    let version = read_at::<1>(file, body)?[0];
    let offset = match version {
        0 => 12,
        1 => 20,
        _ => return Err("MEDIA_MUX_TIMELINE: unsupported header version".into()),
    };
    if body + offset + 4 > end {
        return Err("MEDIA_MUX_TRUNCATED".into());
    }
    Ok(u32::from_be_bytes(read_at(file, body + offset)?))
}

/// 仅放行常见的极小起播/编码器 priming edit list（≤ 120ms 且 1x 常速），拒绝多段剪辑或明显音画偏移。
fn check_elst(
    file: &mut File,
    body: u64,
    end: u64,
    mvhd_timescale: u32,
    mdhd_timescale: u32,
) -> Result<(), String> {
    if body + 8 > end {
        return Err("MEDIA_MUX_TRUNCATED".into());
    }
    let version = read_at::<1>(file, body)?[0];
    let count = u32::from_be_bytes(read_at(file, body + 4)?);
    if count == 0 {
        return Ok(());
    }
    if count > 2 {
        return Err("MEDIA_MUX_TIMELINE: edit list".into());
    }
    let entry_size: u64 = match version {
        0 => 12,
        1 => 20,
        _ => return Err("MEDIA_MUX_TIMELINE: edit list".into()),
    };
    if body + 8 + u64::from(count) * entry_size > end {
        return Err("MEDIA_MUX_TRUNCATED".into());
    }

    let mut pos = body + 8;
    let mut media_entries = 0u32;
    let mut total_offset_ms: u128 = 0;

    for _ in 0..count {
        let (seg_dur, media_time, rate_int, rate_frac) = if version == 0 {
            let seg = u64::from(u32::from_be_bytes(read_at(file, pos)?));
            let mt = i64::from(i32::from_be_bytes(read_at(file, pos + 4)?));
            let ri = i16::from_be_bytes(read_at(file, pos + 8)?);
            let rf = i16::from_be_bytes(read_at(file, pos + 10)?);
            (seg, mt, ri, rf)
        } else {
            let seg = u64::from_be_bytes(read_at(file, pos)?);
            let mt = i64::from_be_bytes(read_at(file, pos + 8)?);
            let ri = i16::from_be_bytes(read_at(file, pos + 16)?);
            let rf = i16::from_be_bytes(read_at(file, pos + 18)?);
            (seg, mt, ri, rf)
        };
        pos += entry_size;

        if media_time == -1 {
            if media_entries > 0 || mvhd_timescale == 0 {
                return Err("MEDIA_MUX_TIMELINE: edit list".into());
            }
            total_offset_ms += u128::from(seg_dur) * 1000 / u128::from(mvhd_timescale);
        } else {
            if rate_int != 1 || rate_frac != 0 || media_time < 0 {
                return Err("MEDIA_MUX_TIMELINE: edit list".into());
            }
            media_entries += 1;
            if media_entries > 1 {
                return Err("MEDIA_MUX_TIMELINE: edit list".into());
            }
            if media_time > 0 {
                let scale = if mdhd_timescale > 0 {
                    mdhd_timescale
                } else {
                    mvhd_timescale
                };
                if scale == 0 {
                    return Err("MEDIA_MUX_TIMELINE: edit list".into());
                }
                total_offset_ms += u128::from(media_time as u64) * 1000 / u128::from(scale);
            }
        }
    }

    if total_offset_ms > u128::from(MAX_PRIMING_OFFSET_MS) {
        return Err("MEDIA_MUX_TIMELINE: edit list".into());
    }
    Ok(())
}

fn read_at<const N: usize>(file: &mut File, pos: u64) -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    file.seek(SeekFrom::Start(pos))
        .and_then(|_| file.read_exact(&mut bytes))
        .map_err(|_| "MEDIA_MUX_TRUNCATED")?;
    Ok(bytes)
}

// 解封装器会为整个片段和样本表分配内存，先检查尺寸和声明的样本数。
fn scan_boxes(
    file: &mut File,
    mut pos: u64,
    end: u64,
    depth: u8,
    budget: &mut Budget,
    remux: bool,
) -> Result<(), String> {
    while pos < end {
        budget.boxes += 1;
        if depth > 8 || budget.boxes > 100_000 {
            return Err("MEDIA_MUX_LIMIT".into());
        }
        let header = read_at::<8>(file, pos)?;
        let kind = &header[4..];
        let mut body = pos + 8;
        let size = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
            0 => end - pos,
            1 => {
                body += 8;
                u64::from_be_bytes(read_at(file, pos + 8)?)
            }
            n => u64::from(n),
        };
        if size < body - pos || size > end - pos {
            return Err("MEDIA_MUX_TRUNCATED".into());
        }
        let next = pos + size;
        if depth == 0 && kind != b"mdat" {
            budget.metadata += size;
            if budget.metadata > MAX_FRAGMENT as u64 {
                return Err("MEDIA_MUX_LIMIT".into());
            }
        }
        match kind {
            b"mvhd" => {
                budget.mvhd_timescale = read_timescale(file, body, next)?;
            }
            b"mdhd" => {
                budget.mdhd_timescale = read_timescale(file, body, next)?;
            }
            b"trak" => {
                budget.mdhd_timescale = 0;
                budget.pending_elst.clear();
                scan_boxes(file, body, next, depth + 1, budget, remux)?;
                let pending = std::mem::take(&mut budget.pending_elst);
                for (elst_body, elst_end) in pending {
                    check_elst(
                        file,
                        elst_body,
                        elst_end,
                        budget.mvhd_timescale,
                        budget.mdhd_timescale,
                    )?;
                }
            }
            b"moov" | b"edts" | b"mdia" | b"minf" | b"stbl" | b"moof" | b"traf" => {
                scan_boxes(file, body, next, depth + 1, budget, remux)?
            }
            b"elst" if remux => {
                budget.pending_elst.push((body, next));
            }
            b"trun" | b"stsz" | b"stz2" | b"stts" | b"ctts" | b"stco" | b"co64" | b"stsc"
            | b"stss" => {
                let offset = if matches!(kind, b"stsz" | b"stz2") {
                    8
                } else {
                    4
                };
                if body + offset + 4 > next {
                    return Err("MEDIA_MUX_TRUNCATED".into());
                }
                let count = u64::from(u32::from_be_bytes(read_at(file, body + offset)?));
                if matches!(kind, b"trun" | b"stsz" | b"stz2") {
                    budget.samples += count;
                }
                if count > MAX_SAMPLES || budget.samples > MAX_SAMPLES {
                    return Err("MEDIA_MUX_LIMIT".into());
                }
            }
            _ => {}
        }
        pos = next;
    }
    Ok(())
}

#[derive(Default)]
struct Timeline {
    end: u64,
    format: Option<(NonZeroU32, SampleEntry)>,
}

impl Timeline {
    fn accept(&mut self, sample: &OwnedSample) -> Result<(), String> {
        let too_negative_cts = sample.composition_time_offset.is_some_and(|v| {
            v < 0
                && u128::from(v.unsigned_abs()) * 1000
                    > u128::from(MAX_PRIMING_OFFSET_MS) * u128::from(sample.timescale.get())
        });
        if sample.timestamp != self.end || too_negative_cts {
            return Err("MEDIA_MUX_TIMELINE: nonzero DTS, gap or negative CTS".into());
        }
        if let Some(entry) = &sample.sample_entry {
            if let Some((_, old)) = &self.format {
                if entry != old {
                    return Err("MEDIA_MUX_FORMAT_CHANGED".into());
                }
            } else {
                self.format = Some((sample.timescale, entry.clone()));
            }
        }
        if self
            .format
            .as_ref()
            .is_none_or(|(scale, _)| *scale != sample.timescale)
        {
            return Err("MEDIA_MUX_INVALID_TRACK".into());
        }
        self.end += u64::from(sample.duration);
        Ok(())
    }
}

#[derive(Clone)]
struct OwnedSample {
    track_kind: TrackKind,
    sample_entry: Option<SampleEntry>,
    keyframe: bool,
    timestamp: u64,
    timescale: NonZeroU32,
    duration: u32,
    composition_time_offset: Option<i64>,
    data_offset: u64,
    data_size: usize,
}

impl OwnedSample {
    fn seconds(&self) -> f64 {
        self.timestamp as f64 / self.timescale.get() as f64
    }
}

enum TrackDemuxer {
    Mp4(Mp4FileDemuxer),
    Fmp4(Fmp4FileDemuxer),
}

fn read_range(
    file: &mut File,
    file_len: u64,
    position: u64,
    size: Option<usize>,
) -> Result<Vec<u8>, String> {
    if position >= file_len {
        return Ok(Vec::new());
    }
    let remaining = (file_len - position) as usize;
    let to_read = match size {
        Some(requested) if requested > MAX_FRAGMENT => return Err("MEDIA_MUX_LIMIT".into()),
        Some(requested) => requested.min(remaining),
        None => remaining.min(1024 * 1024),
    };
    let mut buf = vec![0u8; to_read];
    file.seek(SeekFrom::Start(position))
        .map_err(|e| format!("MEDIA_MUX_IO: seek: {e}"))?;
    let mut filled = 0;
    while filled < to_read {
        let n = file
            .read(&mut buf[filled..])
            .map_err(|e| format!("MEDIA_MUX_IO: read: {e}"))?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

fn detect_mp4_kind(file: &mut File, file_len: u64) -> Result<Mp4FileKind, String> {
    let mut detector = Mp4FileKindDetector::new();
    loop {
        if let Some(kind) = detector
            .file_kind()
            .map_err(|e| format!("MEDIA_MUX_DEMUX: detect kind: {e}"))?
        {
            return Ok(kind);
        }
        let Some(req) = detector.required_input() else {
            return Err("MEDIA_MUX_DEMUX: unable to determine MP4 file kind".into());
        };
        let data = read_range(file, file_len, req.position, req.size)?;
        let eof = data.is_empty();
        detector.handle_input(Input {
            position: req.position,
            data: &data,
        });
        if eof && detector.file_kind().ok().flatten().is_none() {
            return Err("MEDIA_MUX_DEMUX: unexpected EOF while probing MP4".into());
        }
    }
}

impl TrackDemuxer {
    fn open(file: &mut File, file_len: u64) -> Result<Self, String> {
        let kind = detect_mp4_kind(file, file_len)?;
        let mut demuxer = match kind {
            Mp4FileKind::Mp4 => Self::Mp4(Mp4FileDemuxer::new()),
            Mp4FileKind::FragmentedMp4 => Self::Fmp4(Fmp4FileDemuxer::new()),
        };
        demuxer.ensure_tracks(file, file_len)?;
        Ok(demuxer)
    }

    fn ensure_tracks(&mut self, file: &mut File, file_len: u64) -> Result<(), String> {
        loop {
            let req = match self {
                Self::Mp4(d) => {
                    if d.tracks().is_ok() {
                        return Ok(());
                    }
                    d.required_input()
                }
                Self::Fmp4(d) => {
                    if d.tracks().is_ok() {
                        return Ok(());
                    }
                    d.required_input()
                }
            };
            let Some(req) = req else {
                return Err("MEDIA_MUX_DEMUX: missing tracks metadata".into());
            };
            let data = read_range(file, file_len, req.position, req.size)?;
            let eof = data.is_empty();
            let input = Input {
                position: req.position,
                data: &data,
            };
            match self {
                Self::Mp4(d) => d.handle_input(input),
                Self::Fmp4(d) => d.handle_input(input),
            }
            if eof {
                break;
            }
        }
        match self {
            Self::Mp4(d) => d.tracks().map(|_| ()),
            Self::Fmp4(d) => d.tracks().map(|_| ()),
        }
        .map_err(|e| format!("MEDIA_MUX_DEMUX: read tracks: {e}"))
    }

    fn next_sample_for(
        &mut self,
        file: &mut File,
        file_len: u64,
        want: TrackKind,
    ) -> Result<Option<OwnedSample>, String> {
        loop {
            while let Some(req) = match self {
                Self::Mp4(d) => d.required_input(),
                Self::Fmp4(d) => d.required_input(),
            } {
                let data = read_range(file, file_len, req.position, req.size)?;
                let eof = data.is_empty();
                let input = Input {
                    position: req.position,
                    data: &data,
                };
                match self {
                    Self::Mp4(d) => d.handle_input(input),
                    Self::Fmp4(d) => d.handle_input(input),
                }
                if eof {
                    break;
                }
            }

            let next = match self {
                Self::Mp4(d) => d
                    .next_sample()
                    .map_err(|e| format!("MEDIA_MUX_DEMUX: mp4 next_sample: {e}"))?
                    .map(|s| OwnedSample {
                        track_kind: s.track.kind,
                        sample_entry: s.sample_entry.cloned(),
                        keyframe: s.keyframe,
                        timestamp: s.timestamp,
                        timescale: s.track.timescale,
                        duration: s.duration,
                        composition_time_offset: s.composition_time_offset,
                        data_offset: s.data_offset,
                        data_size: s.data_size,
                    }),
                Self::Fmp4(d) => d
                    .next_sample()
                    .map_err(|e| format!("MEDIA_MUX_DEMUX: fmp4 next_sample: {e}"))?
                    .map(|s| OwnedSample {
                        track_kind: s.track.kind,
                        sample_entry: s.sample_entry.cloned(),
                        keyframe: s.keyframe,
                        timestamp: s.timestamp,
                        timescale: s.track.timescale,
                        duration: s.duration,
                        composition_time_offset: s.composition_time_offset,
                        data_offset: s.data_offset,
                        data_size: s.data_size,
                    }),
            };

            match next {
                None => return Ok(None),
                Some(sample) if sample.track_kind == want => {
                    if sample.duration == 0
                        || sample.data_size == 0
                        || sample.data_offset.saturating_add(sample.data_size as u64) > file_len
                    {
                        return Err("MEDIA_MUX_INVALID_SAMPLE".into());
                    }
                    return Ok(Some(sample));
                }
                Some(_) => continue,
            }
        }
    }
}

fn copy_exact_range(
    src: &mut File,
    offset: u64,
    size: usize,
    dst: &mut BufWriter<File>,
    scratch: &mut [u8],
) -> Result<(), String> {
    src.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("MEDIA_MUX_IO: seek sample: {e}"))?;
    let mut left = size;
    while left > 0 {
        let take = left.min(scratch.len());
        src.read_exact(&mut scratch[..take])
            .map_err(|e| format!("MEDIA_MUX_IO: read sample: {e}"))?;
        dst.write_all(&scratch[..take])
            .map_err(|e| format!("MEDIA_MUX_IO: write sample: {e}"))?;
        left -= take;
    }
    Ok(())
}

/// 将一路视频文件（MP4/fMP4）与一路音频文件（MP4/fMP4）无损合流为标准单文件 MP4。
pub(crate) fn remux_video_and_audio<F>(
    video_path: &Path,
    audio_path: &Path,
    output_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(f64) -> Result<(), String>,
{
    let mut v_file =
        File::open(video_path).map_err(|e| format!("MEDIA_MUX_IO: open video: {e}"))?;
    let mut a_file =
        File::open(audio_path).map_err(|e| format!("MEDIA_MUX_IO: open audio: {e}"))?;
    let v_len = v_file
        .metadata()
        .map_err(|e| format!("MEDIA_MUX_IO: video stat: {e}"))?
        .len();
    let a_len = a_file
        .metadata()
        .map_err(|e| format!("MEDIA_MUX_IO: audio stat: {e}"))?
        .len();
    let total_bytes = (v_len + a_len).max(1);

    let mut budget = Budget::default();
    scan_boxes(&mut v_file, 0, v_len, 0, &mut budget, true)?;
    scan_boxes(&mut a_file, 0, a_len, 0, &mut budget, true)?;
    let mut v_demux = TrackDemuxer::open(&mut v_file, v_len)?;
    let mut a_demux = TrackDemuxer::open(&mut a_file, a_len)?;

    let mut v_next = v_demux.next_sample_for(&mut v_file, v_len, TrackKind::Video)?;
    let mut a_next = a_demux.next_sample_for(&mut a_file, a_len, TrackKind::Audio)?;
    if v_next.is_none() || a_next.is_none() {
        return Err("MEDIA_MUX_MISSING_TRACK".into());
    }
    let mut video = Timeline::default();
    let mut audio = Timeline::default();
    let mut muxer = Mp4FileMuxer::new().map_err(|e| format!("MEDIA_MUX_INIT: {e}"))?;
    let out_raw =
        File::create(output_path).map_err(|e| format!("MEDIA_MUX_IO: create output: {e}"))?;
    let mut out = BufWriter::with_capacity(STREAM_COPY_BUF, out_raw);
    let initial = muxer.initial_boxes_bytes();
    out.write_all(initial)
        .map_err(|e| format!("MEDIA_MUX_IO: write initial boxes: {e}"))?;
    let mut cursor = initial.len() as u64;

    let mut scratch = vec![0u8; STREAM_COPY_BUF];
    let mut copied_bytes: u64 = 0;
    let mut sample_count: u64 = 0;

    loop {
        let take_video = match (&v_next, &a_next) {
            (Some(v), Some(a)) => v.seconds() <= a.seconds(),
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => break,
        };

        let sample = if take_video {
            let s = v_next.take().unwrap();
            video.accept(&s)?;
            copy_exact_range(
                &mut v_file,
                s.data_offset,
                s.data_size,
                &mut out,
                &mut scratch,
            )?;
            v_next = v_demux.next_sample_for(&mut v_file, v_len, TrackKind::Video)?;
            s
        } else {
            let s = a_next.take().unwrap();
            audio.accept(&s)?;
            copy_exact_range(
                &mut a_file,
                s.data_offset,
                s.data_size,
                &mut out,
                &mut scratch,
            )?;
            a_next = a_demux.next_sample_for(&mut a_file, a_len, TrackKind::Audio)?;
            s
        };

        let mux_sample = MuxSample {
            track_kind: sample.track_kind,
            sample_entry: sample.sample_entry,
            keyframe: sample.keyframe,
            timescale: sample.timescale,
            duration: sample.duration,
            composition_time_offset: sample.composition_time_offset,
            data_offset: cursor,
            data_size: sample.data_size,
        };
        muxer
            .append_sample(&mux_sample)
            .map_err(|e| format!("MEDIA_MUX_APPEND: {e}"))?;

        cursor += sample.data_size as u64;
        copied_bytes += sample.data_size as u64;
        sample_count += 1;
        if sample_count > MAX_SAMPLES {
            return Err("MEDIA_MUX_LIMIT".into());
        }
        if sample_count % 64 == 0 {
            on_progress((copied_bytes as f64 / total_bytes as f64).clamp(0.0, 0.96))?;
        }
    }

    out.flush()
        .map_err(|e| format!("MEDIA_MUX_IO: flush mdat: {e}"))?;
    let mut raw_file = out
        .into_inner()
        .map_err(|e| format!("MEDIA_MUX_IO: unwrap output: {e}"))?;

    let finalized = muxer
        .finalize()
        .map_err(|e| format!("MEDIA_MUX_FINALIZE: {e}"))?;
    for (offset, bytes) in finalized.offset_and_bytes_pairs() {
        raw_file
            .seek(SeekFrom::Start(offset))
            .map_err(|e| format!("MEDIA_MUX_IO: seek finalized box: {e}"))?;
        raw_file
            .write_all(bytes)
            .map_err(|e| format!("MEDIA_MUX_IO: write finalized box: {e}"))?;
    }
    raw_file
        .flush()
        .map_err(|e| format!("MEDIA_MUX_IO: final flush: {e}"))?;
    validate_mp4(output_path, true)?;
    on_progress(1.0)?;
    Ok(())
}

pub(super) fn validate_mp4(path: &Path, dual: bool) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    scan_boxes(&mut file, 0, len, 0, &mut Budget::default(), false)?;
    for kind in [TrackKind::Video, TrackKind::Audio] {
        if kind == TrackKind::Audio && !dual {
            break;
        }
        let mut demux = TrackDemuxer::open(&mut file, len)?;
        if demux.next_sample_for(&mut file, len, kind)?.is_none() {
            return Err("MEDIA_MUX_MISSING_TRACK".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use shiguredo_mp4::boxes::AudioSampleEntryFields;
    use shiguredo_mp4::boxes::EsdsBox;
    use shiguredo_mp4::boxes::{Avc1Box, AvccBox, Mp4aBox, SampleEntry, VisualSampleEntryFields};
    use shiguredo_mp4::descriptors::{DecoderConfigDescriptor, DecoderSpecificInfo, EsDescriptor};
    use shiguredo_mp4::mux::{Fmp4SegmentMuxer, SegmentMuxerOptions};
    use shiguredo_mp4::{FixedPointNumber, Uint};
    use std::fs;

    fn write_single_track_fmp4(path: &Path, kind: TrackKind) {
        let mut muxer = Fmp4SegmentMuxer::with_options(SegmentMuxerOptions::default()).unwrap();
        let entry = match kind {
            TrackKind::Video => SampleEntry::Avc1(Avc1Box {
                visual: VisualSampleEntryFields {
                    data_reference_index: VisualSampleEntryFields::DEFAULT_DATA_REFERENCE_INDEX,
                    width: 640,
                    height: 360,
                    horizresolution: VisualSampleEntryFields::DEFAULT_HORIZRESOLUTION,
                    vertresolution: VisualSampleEntryFields::DEFAULT_VERTRESOLUTION,
                    frame_count: VisualSampleEntryFields::DEFAULT_FRAME_COUNT,
                    compressorname: VisualSampleEntryFields::NULL_COMPRESSORNAME,
                    depth: VisualSampleEntryFields::DEFAULT_DEPTH,
                },
                avcc_box: AvccBox {
                    avc_profile_indication: 66,
                    profile_compatibility: 0,
                    avc_level_indication: 30,
                    length_size_minus_one: Uint::new(3),
                    sps_list: vec![vec![0x67, 0x42, 0x00, 0x1e]],
                    pps_list: vec![vec![0x68, 0xce, 0x3c, 0x80]],
                    chroma_format: None,
                    bit_depth_luma_minus8: None,
                    bit_depth_chroma_minus8: None,
                    sps_ext_list: Vec::new(),
                },
                unknown_boxes: Vec::new(),
            }),
            TrackKind::Audio => SampleEntry::Mp4a(Mp4aBox {
                audio: AudioSampleEntryFields {
                    data_reference_index: AudioSampleEntryFields::DEFAULT_DATA_REFERENCE_INDEX,
                    channelcount: 2,
                    samplesize: AudioSampleEntryFields::DEFAULT_SAMPLESIZE,
                    samplerate: FixedPointNumber::new(48000u16, 0u16),
                },
                esds_box: EsdsBox {
                    es: EsDescriptor {
                        es_id: 1,
                        stream_priority: Uint::new(0),
                        depends_on_es_id: None,
                        url_string: None,
                        ocr_es_id: None,
                        dec_config_descr: DecoderConfigDescriptor {
                            object_type_indication: 0x40,
                            stream_type: Uint::new(5),
                            up_stream: Uint::new(0),
                            buffer_size_db: Uint::new(0),
                            max_bitrate: 128000,
                            avg_bitrate: 128000,
                            dec_specific_info: Some(DecoderSpecificInfo {
                                payload: vec![0x11, 0x90],
                            }),
                        },
                        sl_config_descr: shiguredo_mp4::descriptors::SlConfigDescriptor,
                    },
                },
                unknown_boxes: Vec::new(),
            }),
            _ => unreachable!(),
        };

        let payload = vec![0x00, 0x00, 0x00, 0x04, 0x65, 0x88, 0x84, 0x21];
        let samples = vec![
            MuxSample {
                track_kind: kind,
                sample_entry: Some(entry),
                keyframe: true,
                timescale: NonZeroU32::new(1000).unwrap(),
                duration: 40,
                composition_time_offset: None,
                data_offset: 0,
                data_size: payload.len(),
            },
            MuxSample {
                track_kind: kind,
                sample_entry: None,
                keyframe: false,
                timescale: NonZeroU32::new(1000).unwrap(),
                duration: 40,
                composition_time_offset: None,
                data_offset: payload.len() as u64,
                data_size: payload.len(),
            },
        ];

        let mut bytes = Vec::new();
        let seg_hdr = muxer.create_media_segment_metadata(&samples).unwrap();
        let init_seg = muxer.init_segment_bytes().unwrap();
        bytes.extend_from_slice(&init_seg);
        bytes.extend_from_slice(&seg_hdr);
        bytes.extend_from_slice(&payload);
        bytes.extend_from_slice(&payload);
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn remuxes_separate_fmp4_video_and_audio_into_single_mp4() {
        let dir = std::env::temp_dir().join(format!("tau-mux-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let v_path = dir.join("video.m4s");
        let a_path = dir.join("audio.m4s");
        let out_path = dir.join("merged.mp4");

        write_single_track_fmp4(&v_path, TrackKind::Video);
        write_single_track_fmp4(&a_path, TrackKind::Audio);

        assert!(
            remux_video_and_audio(&v_path, &v_path, &out_path, |_| Ok(()))
                .unwrap_err()
                .contains("MISSING_TRACK")
        );
        let mut delayed = fs::read(&a_path).unwrap();
        let tfdt = delayed.windows(4).position(|v| v == b"tfdt").unwrap();
        let last = tfdt + if delayed[tfdt + 4] == 1 { 16 } else { 12 };
        delayed[last - 1] = 50;
        fs::write(&a_path, delayed).unwrap();
        assert!(
            remux_video_and_audio(&v_path, &a_path, &out_path, |_| Ok(()))
                .unwrap_err()
                .contains("TIMELINE")
        );
        write_single_track_fmp4(&a_path, TrackKind::Audio);
        let mut last_pct = 0.0;
        remux_video_and_audio(&v_path, &a_path, &out_path, |p| {
            last_pct = p;
            Ok(())
        })
        .unwrap();
        assert_eq!(last_pct, 1.0);

        // 验证合并后的 MP4 同时包含视频轨和音频轨且各含 2 个样本
        let data = fs::read(&out_path).unwrap();
        let mut demuxer = Mp4FileDemuxer::new();
        demuxer.handle_input(Input {
            position: 0,
            data: &data,
        });
        let tracks = demuxer.tracks().unwrap();
        assert_eq!(tracks.len(), 2);
        assert!(tracks.iter().any(|t| t.kind == TrackKind::Video));
        assert!(tracks.iter().any(|t| t.kind == TrackKind::Audio));

        let mut v_cnt = 0;
        let mut a_cnt = 0;
        while let Some(s) = demuxer.next_sample().unwrap() {
            match s.track.kind {
                TrackKind::Video => v_cnt += 1,
                TrackKind::Audio => a_cnt += 1,
                _ => {}
            }
        }
        assert_eq!(v_cnt, 2);
        assert_eq!(a_cnt, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    fn build_elst_box(entries: &[(u32, i32, i16, i16)]) -> Vec<u8> {
        let mut buf = Vec::new();
        let size = (16 + entries.len() * 12) as u32;
        buf.extend_from_slice(&size.to_be_bytes());
        buf.extend_from_slice(b"elst");
        buf.extend_from_slice(&[0, 0, 0, 0]);
        buf.extend_from_slice(&(entries.len() as u32).to_be_bytes());
        for &(seg_dur, media_time, rate_int, rate_frac) in entries {
            buf.extend_from_slice(&seg_dur.to_be_bytes());
            buf.extend_from_slice(&media_time.to_be_bytes());
            buf.extend_from_slice(&rate_int.to_be_bytes());
            buf.extend_from_slice(&rate_frac.to_be_bytes());
        }
        buf
    }

    #[test]
    fn elst_allows_small_priming_and_rejects_large_offset() {
        let dir = std::env::temp_dir().join(format!("tau-elst-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 2048 samples @ 48kHz ≈ 42ms AAC priming（允许）
        let small = build_elst_box(&[(48000, 2048, 1, 0)]);
        let small_path = dir.join("small.bin");
        fs::write(&small_path, &small).unwrap();
        let mut f = File::open(&small_path).unwrap();
        assert!(check_elst(&mut f, 8, small.len() as u64, 1000, 48000).is_ok());

        // 500ms 空 edit 延迟（拒绝）
        let large = build_elst_box(&[(500, -1, 1, 0), (10000, 0, 1, 0)]);
        let large_path = dir.join("large.bin");
        fs::write(&large_path, &large).unwrap();
        let mut f2 = File::open(&large_path).unwrap();
        assert!(check_elst(&mut f2, 8, large.len() as u64, 1000, 48000)
            .unwrap_err()
            .contains("edit list"));

        let _ = fs::remove_dir_all(&dir);
    }
}
