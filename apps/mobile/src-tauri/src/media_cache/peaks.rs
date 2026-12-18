use super::*;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as DecodeError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub(super) fn peaks(
    app: &AppHandle,
    scope: &ResourceScope,
    reference: &str,
    buckets: usize,
) -> Result<Vec<f32>, String> {
    let source = check_scope(app, scope)?;
    let root = resolve_app_dir(app)?;
    let dir = library_resources::directory(&root, &source);
    let path = library_resources::resolve_local_file(app, scope, reference)?
        .ok_or("MEDIA_PEAKS_MISSING")?;
    let canonical = path.canonicalize().map_err(|_| "MEDIA_PEAKS_MISSING")?;
    if !canonical.starts_with(dir.canonicalize().map_err(|_| "MEDIA_PEAKS_MISSING")?)
        || !canonical.is_file()
    {
        return Err("MEDIA_PEAKS_INVALID".into());
    }
    let cache = root.join("audio-peaks");
    let key = hash_key(&format!("v2:{source}:{reference}:{buckets}"));
    let output = cache.join(format!("{key}.json"));
    if let Ok(raw) = fs::read(&output) {
        if let Ok(values) = serde_json::from_slice::<Vec<f32>>(&raw) {
            if values.len() == buckets {
                return Ok(values);
            }
        }
    }
    let values = compute_audio_peaks(&canonical, buckets)?;
    check_scope(app, scope)?;
    if let Ok(json) = serde_json::to_vec(&values) {
        let _ = fs::create_dir_all(cache);
        let _ = fs::write(output, json);
    }
    Ok(values)
}

fn compute_audio_peaks(path: &Path, buckets: usize) -> Result<Vec<f32>, String> {
    let file = File::open(path).map_err(|e| format!("MEDIA_PEAKS_IO: open: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|v| v.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("MEDIA_PEAKS_DECODE: probe: {e}"))?;

    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| "MEDIA_PEAKS_DECODE: no default audio track".to_string())?;
    let track_id = track.id;
    let expected = track
        .codec_params
        .n_frames
        .filter(|n| *n > 0)
        .ok_or("MEDIA_PEAKS_UNKNOWN_LENGTH")?;
    let mut frames = 0u64;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("MEDIA_PEAKS_DECODE: codec: {e}"))?;

    let mut samples_max: Vec<f32> = Vec::new();
    // 粗降采样每 512 帧记一次绝对峰值，再映射到目标桶数，避免长音频占大内存
    let mut acc_peak: f32 = 0.0;
    let mut acc_count: usize = 0;

    loop {
        let packet = match format.next_packet() {
            Ok(pkt) => pkt,
            Err(DecodeError::IoError(err)) if err.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(_) => return Err("MEDIA_PEAKS_INCOMPLETE".into()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(_) => return Err("MEDIA_PEAKS_INCOMPLETE".into()),
        };
        frames += decoded.frames() as u64;
        if samples_max.len() > 4_000_000 {
            return Err("MEDIA_PEAKS_LIMIT".into());
        }
        let mut sbuf = SampleBuffer::<f32>::new(decoded.capacity() as u64, *decoded.spec());
        sbuf.copy_interleaved_ref(decoded);
        for sample in sbuf.samples() {
            let amp = sample.abs();
            if amp > acc_peak {
                acc_peak = amp;
            }
            acc_count += 1;
            if acc_count >= 512 {
                samples_max.push(acc_peak);
                acc_peak = 0.0;
                acc_count = 0;
            }
        }
    }
    if acc_count > 0 {
        samples_max.push(acc_peak);
    }

    if samples_max.is_empty() || frames < expected {
        return Err("MEDIA_PEAKS_INCOMPLETE".into());
    }

    let mut out = vec![0.0_f32; buckets];
    let n = samples_max.len();
    for (idx, val) in samples_max.into_iter().enumerate() {
        let b = (idx * buckets / n).min(buckets - 1);
        if val > out[b] {
            out[b] = val;
        }
    }

    let global_max = out.iter().copied().fold(0.0_f32, f32::max).max(0.001);
    for v in &mut out {
        *v = ((*v / global_max).powf(0.75)).clamp(0.0, 1.0);
    }
    Ok(out)
}
