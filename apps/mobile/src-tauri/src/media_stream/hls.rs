use super::{http_url, ProxyResult, BAD_GATEWAY};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};
use url::Url;

pub(super) const MAX_PLAYLIST_BYTES: usize = 10 * 1024 * 1024;
const MAX_RESOURCES_PER_SESSION: usize = 50_000;
const MAX_DEPTH: usize = 16;
// 很短的相对 URI 也可能展开为很长的绝对地址。
const MAX_MAPPING_BYTES: usize = 32 * 1024 * 1024;
static URI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\bURI\s*=\s*"([^"]*)""#).unwrap());

struct Resource {
    parent: usize,
    playlist: bool,
    url: Url,
    version: u64,
}

#[derive(Default)]
pub(super) struct Catalog {
    keys: HashMap<(usize, String), usize>,
    resources: Vec<Resource>,
    bytes: usize,
}

impl Catalog {
    pub(super) fn route(&self, filename: &str) -> Option<(usize, bool)> {
        let (digits, playlist) = match filename.strip_suffix(".m3u8") {
            Some(id) => (id, true),
            None => (filename, false),
        };
        let id: usize = digits.parse().ok()?;
        let resource = self.resources.get(id.checked_sub(1)?)?;
        (digits == id.to_string() && resource.playlist == playlist).then_some((id, playlist))
    }

    // 0 是根清单。从旧资源向上查找刷新后第一个可读取的父清单。
    pub(super) fn current(&self, mut id: usize, version: u64, root: &Url) -> (usize, Url) {
        while id != 0 {
            let entry = &self.resources[id - 1];
            if entry.version == version {
                return (id, entry.url.clone());
            }
            id = entry.parent;
        }
        (0, root.clone())
    }

    pub(super) fn rewrite(
        &mut self,
        parent: usize,
        version: u64,
        token: &str,
        base: &Url,
        text: &str,
    ) -> ProxyResult<String> {
        let mut ancestor = parent;
        for _ in 1..MAX_DEPTH {
            if ancestor == 0 {
                break;
            }
            ancestor = self.resources[ancestor - 1].parent;
        }
        if ancestor != 0 || text.len() > MAX_PLAYLIST_BYTES {
            return Err(BAD_GATEWAY);
        }
        let text = text.trim_start_matches('\u{feff}');
        if text.lines().next().map(str::trim) != Some("#EXTM3U") {
            return Err(BAD_GATEWAY);
        }
        let mut pending = Vec::new();
        let mut next_id = self.resources.len();
        let mut bytes = self.bytes;
        let mut occurrences = HashMap::new();
        let mut aliases = HashMap::new();
        let mut register = |raw: &str, playlist: bool, key: String| -> ProxyResult<String> {
            if raw.is_empty() || pending.len() >= MAX_RESOURCES_PER_SESSION {
                return Err(BAD_GATEWAY);
            }
            let url = http_url(base.join(raw).map_err(|_| BAD_GATEWAY)?)?;
            let playlist = playlist || url.path().to_ascii_lowercase().ends_with(".m3u8");
            // 同一级可能有两条参数相同的变体，按出现次序消歧，签名不参与身份。
            let count = occurrences.entry(key.clone()).or_insert(0usize);
            *count += 1;
            let key = (parent, format!("{key}\0{count}"));
            let id = if let Some(&id) = self.keys.get(&key) {
                bytes -= self.resources[id - 1].url.as_str().len();
                id
            } else {
                next_id += 1;
                bytes += key.1.len();
                next_id
            };
            bytes += url.as_str().len();
            if next_id > MAX_RESOURCES_PER_SESSION || bytes > MAX_MAPPING_BYTES {
                return Err(BAD_GATEWAY);
            }
            // 隐式 BYTERANGE 偏移要求相邻分片使用同一个 URI。
            let local_id = *aliases.entry((url.clone(), playlist)).or_insert(id);
            pending.push((
                key,
                id,
                Resource {
                    parent,
                    url,
                    playlist,
                    version,
                },
            ));
            let suffix = if playlist { ".m3u8" } else { "" };
            Ok(format!("/video-stream/{token}/res/{local_id}{suffix}"))
        };

        let mut out = String::with_capacity(text.len());
        let mut variant = None;
        let mut sequence = 0u64;
        let mut attribute_index = 0usize;
        for (index, line) in text.split('\n').enumerate() {
            if index > 0 {
                out.push('\n')
            }
            let line = line.trim_end_matches('\r');
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !trimmed.starts_with('#') {
                let playlist = variant.is_some();
                let key = match variant.take() {
                    Some(v) => v,
                    None => {
                        let key = format!("segment:{sequence}");
                        sequence = sequence.checked_add(1).ok_or(BAD_GATEWAY)?;
                        key
                    }
                };
                out.push_str(&register(trimmed, playlist, key)?);
                continue;
            }
            let (name, value) = trimmed.split_once(':').unwrap_or((trimmed, ""));
            let name = name.to_ascii_uppercase();
            if name == "#EXT-X-MEDIA-SEQUENCE" {
                sequence = value.trim().parse().map_err(|_| BAD_GATEWAY)?;
            }
            if name == "#EXT-X-STREAM-INF" {
                variant = Some(URI.replace_all(trimmed, "URI").into_owned());
            }
            let playlist = matches!(
                name.as_str(),
                "#EXT-X-MEDIA" | "#EXT-X-I-FRAME-STREAM-INF" | "#EXT-X-RENDITION-REPORT"
            );
            let mut start = 0;
            for captures in URI.captures_iter(line) {
                let raw = captures.get(1).ok_or(BAD_GATEWAY)?;
                let key = if playlist {
                    URI.replace_all(trimmed, "URI").into_owned()
                } else {
                    let key = format!("{name}:{sequence}:{attribute_index}");
                    attribute_index += 1;
                    key
                };
                out.push_str(&line[start..raw.start()]);
                out.push_str(&register(raw.as_str(), playlist, key)?);
                start = raw.end();
            }
            out.push_str(&line[start..]);
        }
        // 整张清单校验成功后一次发布，失败时播放器手上的旧路径仍可用。
        for (key, id, entry) in pending {
            if id > self.resources.len() {
                self.resources.push(entry);
                self.keys.insert(key, id);
            } else {
                self.resources[id - 1] = entry;
            }
        }
        self.bytes = bytes;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn master_and_media_keep_local_paths_when_signatures_change() {
        let mut catalog = Catalog::default();
        let base = Url::parse("https://example.org/live/root.m3u8?sig=a").unwrap();
        let master="#EXTM3U\r\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"audio?sig=a\"\r\n#EXT-X-I-FRAME-STREAM-INF:URI=\"/i?sig=a\"\r\n#EXT-X-STREAM-INF:BANDWIDTH=200\r\nvideo?sig=a\r\nhttps://other.example/h.m3u8?sig=a";
        let first = catalog.rewrite(0, 0, "test", &base, master).unwrap();
        assert!(!first.contains("sig="));
        assert_eq!(first.matches(".m3u8").count(), 4);
        assert_eq!(
            first,
            catalog
                .rewrite(0, 1, "test", &base, &master.replace("sig=a", "sig=b"))
                .unwrap()
        );
        let parent = first.lines().nth(4).unwrap().rsplit('/').next().unwrap();
        let (id, playlist) = catalog.route(parent).unwrap();
        assert!(playlist);
        assert_eq!(
            catalog.current(id, 1, &base).1.as_str(),
            "https://example.org/live/video?sig=b"
        );
        let body="#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-MAP:URI=\"init.mp4?x=1\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://other.example/key\"\nclip.ts?x=1\n#EXT-X-RENDITION-REPORT:URI=\"../next\"";
        let output = catalog.rewrite(id, 1, "test", &base, body).unwrap();
        assert!(!output.contains("other.example"));
        assert!(!output.contains("init.mp4"));
        assert!(output.ends_with(".m3u8\""));
        let segment = output.lines().nth(4).unwrap().rsplit('/').next().unwrap();
        let (segment, _) = catalog.route(segment).unwrap();
        assert_eq!(catalog.current(segment, 2, &base).0, 0);
        catalog.rewrite(0, 2, "test", &base, master).unwrap();
        assert_eq!(catalog.current(segment, 2, &base).0, id);
        assert_eq!(
            output,
            catalog
                .rewrite(id, 2, "test", &base, &body.replace("x=1", "x=2"))
                .unwrap()
        );
        assert_eq!(
            catalog.current(segment, 2, &base).1.as_str(),
            "https://example.org/live/clip.ts?x=2"
        );
    }

    #[test]
    fn implicit_byte_ranges_share_a_resource_across_signature_changes() {
        let mut catalog = Catalog::default();
        let base = Url::parse("https://example.org/stream").unwrap();
        let playlist =
            "#EXTM3U\n#EXT-X-BYTERANGE:20@0\nall.mp4?sig=a\n#EXT-X-BYTERANGE:30\nall.mp4?sig=a";
        let first = catalog.rewrite(0, 0, "test", &base, playlist).unwrap();
        let second = catalog
            .rewrite(0, 1, "test", &base, &playlist.replace("sig=a", "sig=b"))
            .unwrap();
        let paths = second
            .lines()
            .filter(|s| s.starts_with('/'))
            .collect::<Vec<_>>();
        assert_eq!(paths[0], paths[1]);
        assert_eq!(first, second);
    }

    #[test]
    fn rejected_playlist_does_not_publish_partial_resources() {
        let mut catalog = Catalog::default();
        let base = Url::parse("http://192.168.0.5:9000/a").unwrap();
        for invalid in [
            "file:///local",
            "data:text/plain,x",
            "ftp://example.org/key",
            "https://name:pass@example.org/x",
        ] {
            for input in [
                format!("#EXTM3U\nok.ts\n{invalid}"),
                format!("#EXTM3U\n#EXT-X-KEY:URI=\"{invalid}\""),
            ] {
                assert!(catalog.rewrite(0, 0, "t", &base, &input).is_err());
            }
        }
        assert!(catalog.route("1").is_none());
    }
}
