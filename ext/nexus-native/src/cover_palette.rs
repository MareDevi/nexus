use std::sync::Mutex;
use std::time::Duration;

use nsh_core::prelude::*;
use serde::Serialize;

use crate::blocking::run_on_thread;

const SAMPLE_DIM: u32 = 24;
const MAX_CACHE_ENTRIES: usize = 128;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_IMAGE_DIMENSION: u32 = 8192;
const MAX_IMAGE_ALLOC_BYTES: u64 = 64 * 1024 * 1024;
const MAX_REDIRECTS: usize = 4;
const CONNECT_TIMEOUT_SECS: u64 = 3;
const GLOBAL_TIMEOUT_SECS: u64 = 5;
const MAX_HEADER_COUNT: usize = 16;
const HUE_BINS: usize = 12;
const MIN_COLOR_DISTANCE: f32 = 0.06;
const MAX_LUMA: f32 = 0.33;
const MIN_LUMA: f32 = 0.085;

type RgbF = [f32; 3];

const FALLBACK_COLORS: [RgbF; 4] = [
    [0.32, 0.24, 0.17],
    [0.17, 0.15, 0.14],
    [0.25, 0.19, 0.26],
    [0.11, 0.16, 0.22],
];

#[derive(Debug, Clone, Copy, Default)]
struct Accumulator {
    weight: f32,
    r: f32,
    g: f32,
    b: f32,
}

impl Accumulator {
    fn add(&mut self, rgb: RgbF, weight: f32) {
        self.weight += weight;
        self.r += rgb[0] * weight;
        self.g += rgb[1] * weight;
        self.b += rgb[2] * weight;
    }

    fn average(&self) -> Option<RgbF> {
        if self.weight <= f32::EPSILON {
            return None;
        }
        Some([
            self.r / self.weight,
            self.g / self.weight,
            self.b / self.weight,
        ])
    }
}

struct CacheEntry {
    key: String,
    json: String,
    tick: u64,
}

#[derive(Default)]
struct PaletteCache {
    entries: Vec<CacheEntry>,
    tick: u64,
}

impl PaletteCache {
    fn get(&mut self, key: &str) -> Option<String> {
        self.tick += 1;
        let tick = self.tick;
        if let Some(entry) = self.entries.iter_mut().find(|entry| entry.key == key) {
            entry.tick = tick;
            return Some(entry.json.clone());
        }
        None
    }

    fn put(&mut self, key: &str, json: &str) {
        self.tick += 1;
        let tick = self.tick;
        if let Some(entry) = self.entries.iter_mut().find(|entry| entry.key == key) {
            entry.json = json.to_owned();
            entry.tick = tick;
            return;
        }
        if self.entries.len() >= MAX_CACHE_ENTRIES {
            if let Some(oldest) = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.tick)
                .map(|(index, _)| index)
            {
                self.entries.remove(oldest);
            }
        }
        self.entries.push(CacheEntry {
            key: key.to_owned(),
            json: json.to_owned(),
            tick,
        });
    }
}

static PALETTE_CACHE: Mutex<PaletteCache> = Mutex::new(PaletteCache {
    entries: Vec::new(),
    tick: 0,
});

fn cache_get(key: &str) -> Option<String> {
    let mut guard = PALETTE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get(key)
}

fn cache_put(key: &str, json: &str) {
    let mut guard = PALETTE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.put(key, json);
}

fn luma(rgb: RgbF) -> f32 {
    0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

fn rgb_distance(a: RgbF, b: RgbF) -> f32 {
    let dr = a[0] - b[0];
    let dg = a[1] - b[1];
    let db = a[2] - b[2];
    (dr * dr + dg * dg + db * db).sqrt()
}

fn rgb_to_hsl(rgb: [f32; 3]) -> (f32, f32, f32) {
    let r = rgb[0].clamp(0.0, 1.0);
    let g = rgb[1].clamp(0.0, 1.0);
    let b = rgb[2].clamp(0.0, 1.0);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let lightness = (max + min) * 0.5;
    let delta = max - min;
    if delta <= 1e-6 {
        return (0.0, 0.0, lightness);
    }
    let saturation = delta / (1.0 - (2.0 * lightness - 1.0).abs());
    let hue = if max == r {
        60.0 * ((g - b) / delta).rem_euclid(6.0)
    } else if max == g {
        60.0 * (((b - r) / delta) + 2.0)
    } else {
        60.0 * (((r - g) / delta) + 4.0)
    };
    (hue.rem_euclid(360.0), saturation.clamp(0.0, 1.0), lightness)
}

fn hsl_to_rgb(hue: f32, saturation: f32, lightness: f32) -> [f32; 3] {
    let h = hue.rem_euclid(360.0);
    let s = saturation.clamp(0.0, 1.0);
    let l = lightness.clamp(0.0, 1.0);
    let chroma = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = h / 60.0;
    let x = chroma * (1.0 - (hp % 2.0 - 1.0).abs());
    let (r, g, b) = match hp.floor() as i32 {
        0 => (chroma, x, 0.0),
        1 => (x, chroma, 0.0),
        2 => (0.0, chroma, x),
        3 => (0.0, x, chroma),
        4 => (x, 0.0, chroma),
        _ => (chroma, 0.0, x),
    };
    let m = l - chroma * 0.5;
    [
        (r + m).clamp(0.0, 1.0),
        (g + m).clamp(0.0, 1.0),
        (b + m).clamp(0.0, 1.0),
    ]
}

fn sample_weight(saturation: f32, lightness: f32) -> f32 {
    let midtone = 1.0 - ((lightness - 0.45).abs() / 0.55).min(1.0) * 0.78;
    let saturation_boost = 0.10 + saturation * 1.6;
    let extreme_penalty = if lightness > 0.80 {
        1.0 - ((lightness - 0.80) / 0.20) * 0.70
    } else if lightness < 0.06 {
        0.45 + (lightness / 0.06) * 0.55
    } else {
        1.0
    };
    (saturation_boost * midtone * extreme_penalty).max(0.001)
}

fn clamp_readable(mut rgb: RgbF) -> RgbF {
    rgb = [
        rgb[0].clamp(0.0, 1.0),
        rgb[1].clamp(0.0, 1.0),
        rgb[2].clamp(0.0, 1.0),
    ];
    let lum = luma(rgb);
    if lum > MAX_LUMA {
        let scale = MAX_LUMA / lum;
        rgb = [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
    } else if lum < MIN_LUMA {
        if lum <= 1e-5 {
            rgb = [0.18, 0.155, 0.13];
        } else {
            let scale = MIN_LUMA / lum;
            rgb = [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
        }
    }
    [
        rgb[0].clamp(0.0, 0.55),
        rgb[1].clamp(0.0, 0.55),
        rgb[2].clamp(0.0, 0.55),
    ]
}

fn neutral_color(rgb: RgbF) -> RgbF {
    let brightness = luma(rgb).clamp(0.0, 1.0);
    let lightness = 0.125 + brightness * 0.075;
    clamp_readable(hsl_to_rgb(28.0, 0.16, lightness))
}

fn ambient_color(rgb: RgbF) -> RgbF {
    let (hue, saturation, lightness) = rgb_to_hsl(rgb);
    if saturation < 0.12 {
        return neutral_color(rgb);
    }
    let adjusted = hsl_to_rgb(
        hue,
        saturation.clamp(0.32, 0.86),
        lightness.clamp(0.15, 0.36),
    );
    clamp_readable(adjusted)
}

fn mono_palette(source: RgbF) -> [RgbF; 4] {
    let brightness = luma(source).clamp(0.0, 1.0);
    let lift = 0.13 + brightness * 0.07;
    [
        clamp_readable(hsl_to_rgb(30.0, 0.22, lift + 0.03)),
        clamp_readable(hsl_to_rgb(18.0, 0.10, lift - 0.02)),
        clamp_readable(hsl_to_rgb(285.0, 0.14, lift)),
        clamp_readable(hsl_to_rgb(215.0, 0.16, lift - 0.04)),
    ]
}

fn ensure_distinct(colors: &mut [RgbF; 4]) {
    for index in 1..colors.len() {
        let mut attempts = 0;
        while (0..index)
            .any(|earlier| rgb_distance(colors[index], colors[earlier]) < MIN_COLOR_DISTANCE)
            && attempts < 6
        {
            let (hue, saturation, lightness) = rgb_to_hsl(colors[index]);
            let direction = if index % 2 == 0 { 1.0 } else { -1.0 };
            let shift = 30.0 * (attempts as f32 + 1.0) * direction;
            let lightness_delta = if attempts % 2 == 0 { -0.045 } else { 0.045 };
            colors[index] = ambient_color(hsl_to_rgb(
                hue + shift,
                (saturation + 0.06).min(0.86),
                (lightness + lightness_delta).clamp(0.14, 0.36),
            ));
            attempts += 1;
        }
        if (0..index)
            .any(|earlier| rgb_distance(colors[index], colors[earlier]) < MIN_COLOR_DISTANCE)
        {
            for candidate in FALLBACK_COLORS {
                if (0..index)
                    .all(|earlier| rgb_distance(candidate, colors[earlier]) >= MIN_COLOR_DISTANCE)
                {
                    colors[index] = candidate;
                    break;
                }
            }
        }
    }
}

fn hue_bin_distance(a: usize, b: usize) -> usize {
    let diff = a.abs_diff(b);
    diff.min(HUE_BINS - diff)
}

fn complete_palette(mut colors: Vec<RgbF>, neutral_source: RgbF) -> [RgbF; 4] {
    if colors.is_empty() {
        let mut palette = mono_palette(neutral_source);
        ensure_distinct(&mut palette);
        return palette;
    }
    let existing = colors.clone();
    let mut slot = colors.len();
    while colors.len() < 4 {
        let base = existing[slot % existing.len()];
        let (hue, saturation, lightness) = rgb_to_hsl(base);
        let shift = match slot % 4 {
            0 => 14.0,
            1 => -16.0,
            2 => 24.0,
            _ => -22.0,
        };
        let lightness_delta = if slot % 2 == 0 { -0.05 } else { 0.05 };
        let variant = ambient_color(hsl_to_rgb(
            hue + shift,
            (saturation + 0.08).min(0.86),
            (lightness + lightness_delta).clamp(0.14, 0.36),
        ));
        colors.push(variant);
        slot += 1;
    }
    let mut palette = [colors[0], colors[1], colors[2], colors[3]];
    ensure_distinct(&mut palette);
    palette
}

fn extract_palette_from_samples(samples: &[[u8; 3]]) -> [RgbF; 4] {
    let mut overall = Accumulator::default();
    let mut achromatic = Accumulator::default();
    let mut bins = [Accumulator::default(); HUE_BINS];

    for pixel in samples {
        let rgb = [
            f32::from(pixel[0]) / 255.0,
            f32::from(pixel[1]) / 255.0,
            f32::from(pixel[2]) / 255.0,
        ];
        let (hue, saturation, lightness) = rgb_to_hsl(rgb);
        let weight = sample_weight(saturation, lightness);
        overall.add(rgb, weight);
        if saturation <= 0.12 {
            achromatic.add(rgb, weight);
        } else {
            let bin = ((hue / 30.0).floor() as i32).rem_euclid(HUE_BINS as i32) as usize;
            bins[bin].add(rgb, weight);
        }
    }

    let mut ranked: Vec<usize> = (0..HUE_BINS)
        .filter(|&index| bins[index].weight > f32::EPSILON)
        .collect();
    ranked.sort_by(|&a, &b| bins[b].weight.total_cmp(&bins[a].weight));

    let mut chosen: Vec<usize> = Vec::new();
    for &index in &ranked {
        if chosen
            .iter()
            .all(|&picked| hue_bin_distance(picked, index) >= 2)
        {
            chosen.push(index);
            if chosen.len() == 4 {
                break;
            }
        }
    }
    if chosen.len() < 4 {
        for &index in &ranked {
            if !chosen.contains(&index)
                && chosen
                    .iter()
                    .all(|&picked| hue_bin_distance(picked, index) >= 1)
            {
                chosen.push(index);
                if chosen.len() == 4 {
                    break;
                }
            }
        }
    }

    let colors: Vec<RgbF> = chosen
        .iter()
        .filter_map(|&index| bins[index].average())
        .map(ambient_color)
        .collect();

    let neutral_source = achromatic
        .average()
        .or_else(|| overall.average())
        .unwrap_or([0.5, 0.45, 0.4]);

    complete_palette(colors, neutral_source)
}

fn downsample_to_samples(rgb: &image::RgbImage) -> Vec<[u8; 3]> {
    let width = rgb.width();
    let height = rgb.height();
    let cell_count = (SAMPLE_DIM * SAMPLE_DIM) as usize;
    let mut sums = vec![[0u32; 3]; cell_count];
    let mut counts = vec![0u32; cell_count];

    for y in 0..height {
        let cell_y = ((y * SAMPLE_DIM) / height).min(SAMPLE_DIM - 1);
        let row = (cell_y * SAMPLE_DIM) as usize;
        for x in 0..width {
            let cell_x = ((x * SAMPLE_DIM) / width).min(SAMPLE_DIM - 1);
            let index = row + cell_x as usize;
            let pixel = rgb.get_pixel(x, y);
            sums[index][0] += u32::from(pixel[0]);
            sums[index][1] += u32::from(pixel[1]);
            sums[index][2] += u32::from(pixel[2]);
            counts[index] += 1;
        }
    }

    sums.iter()
        .zip(counts.iter())
        .map(|(sum, &count)| {
            if count == 0 {
                [0, 0, 0]
            } else {
                [
                    (sum[0] / count) as u8,
                    (sum[1] / count) as u8,
                    (sum[2] / count) as u8,
                ]
            }
        })
        .collect()
}

fn image_decode_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_IMAGE_ALLOC_BYTES);
    limits
}

fn extract_palette_from_bytes(bytes: &[u8]) -> Option<[RgbF; 4]> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        return None;
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    reader.limits(image_decode_limits());
    let decoded = reader.decode().ok()?;
    let rgb = decoded.into_rgb8();
    if rgb.width() == 0 || rgb.height() == 0 {
        return None;
    }
    let samples = downsample_to_samples(&rgb);
    Some(extract_palette_from_samples(&samples))
}

#[derive(Serialize)]
struct PaletteResponse {
    ok: bool,
    colors: [[f32; 3]; 4],
    hex: [String; 4],
}

fn round_channel(value: f32) -> f32 {
    (value.clamp(0.0, 1.0) * 1000.0).round() / 1000.0
}

fn channel_hex(color: [f32; 3]) -> String {
    let to_byte = |channel: f32| (channel.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!(
        "#{:02x}{:02x}{:02x}",
        to_byte(color[0]),
        to_byte(color[1]),
        to_byte(color[2])
    )
}

fn palette_response_json(ok: bool, colors: &[RgbF; 4]) -> String {
    let rounded = colors.map(|color| {
        [
            round_channel(color[0]),
            round_channel(color[1]),
            round_channel(color[2]),
        ]
    });
    let hex = rounded.map(channel_hex);
    let response = PaletteResponse {
        ok,
        colors: rounded,
        hex,
    };
    serde_json::to_string(&response).unwrap_or_else(|_| {
        r##"{"ok":false,"colors":[[0.32,0.24,0.17],[0.17,0.15,0.14],[0.25,0.19,0.26],[0.11,0.16,0.22]],"hex":["#523d2b","#2b2624","#403042","#1c2938"]}"##.to_owned()
    })
}

fn fallback_json() -> String {
    palette_response_json(false, &FALLBACK_COLORS)
}

fn is_token_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn is_safe_header_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && value
            .bytes()
            .all(|byte| byte == b'\t' || (0x20..=0x7e).contains(&byte))
}

fn parse_headers_json(raw: &str) -> Vec<(String, String)> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let Some(map) = value.as_object() else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(key, value)| {
            let name = key.trim();
            let header_value = value.as_str()?.trim();
            (is_token_header_name(name) && is_safe_header_value(header_value))
                .then(|| (name.to_owned(), header_value.to_owned()))
        })
        .take(MAX_HEADER_COUNT)
        .collect()
}

fn is_image_content_type(value: &str) -> bool {
    let media_type = value.split(';').next().unwrap_or_default().trim();
    media_type
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
        && media_type.len() > 6
}

fn is_auth_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("authorization")
        || name.eq_ignore_ascii_case("proxy-authorization")
        || name.eq_ignore_ascii_case("x-emby-token")
        || name.eq_ignore_ascii_case("cookie")
}

fn parse_http_uri(url: &str) -> Option<ureq::http::Uri> {
    let uri = url.parse::<ureq::http::Uri>().ok()?;
    let scheme = uri.scheme_str()?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
        return None;
    }
    if uri.authority()?.as_str().contains('@') {
        return None;
    }
    uri.host()?;
    Some(uri)
}

fn same_origin(a: &ureq::http::Uri, b: &ureq::http::Uri) -> bool {
    let scheme = |uri: &ureq::http::Uri| uri.scheme_str().map(str::to_ascii_lowercase);
    let default_port = |uri: &ureq::http::Uri| {
        if uri
            .scheme_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("https"))
        {
            443
        } else {
            80
        }
    };
    scheme(a) == scheme(b)
        && a.host()
            .zip(b.host())
            .is_some_and(|(left, right)| left.eq_ignore_ascii_case(right))
        && a.port_u16().unwrap_or(default_port(a)) == b.port_u16().unwrap_or(default_port(b))
}

fn resolve_redirect_url(base: &str, location: &str) -> Option<String> {
    let location = location.trim();
    if location.is_empty() || location.contains('\r') || location.contains('\n') {
        return None;
    }
    if location.contains("://") {
        return Some(location.to_owned());
    }
    let base_uri = parse_http_uri(base)?;
    let scheme = base_uri.scheme_str()?;
    let authority = base_uri.authority()?.as_str();
    if location.starts_with("//") {
        return Some(format!("{scheme}:{location}"));
    }
    if location.starts_with('/') {
        return Some(format!("{scheme}://{authority}{location}"));
    }
    let base_path = base_uri.path();
    let dir = match base_path.rfind('/') {
        Some(index) => &base_path[..=index],
        None => "/",
    };
    Some(format!("{scheme}://{authority}{dir}{location}"))
}

fn fetch_cover_bytes(url: &str, headers_json: &str) -> Option<Vec<u8>> {
    let mut current_url = url.to_owned();
    parse_http_uri(&current_url)?;
    let mut headers = parse_headers_json(headers_json);
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(CONNECT_TIMEOUT_SECS)))
        .timeout_global(Some(Duration::from_secs(GLOBAL_TIMEOUT_SECS)))
        .http_status_as_error(false)
        .max_redirects(0)
        .build();
    let agent = ureq::Agent::new_with_config(config);

    for hop in 0..=MAX_REDIRECTS {
        let current_uri = parse_http_uri(&current_url)?;
        let mut request = agent.get(&current_url).header(
            "Accept",
            "image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5",
        );
        for (name, value) in &headers {
            request = request.header(name, value);
        }
        let mut response = request.call().ok()?;
        let status = response.status().as_u16();

        if (300..400).contains(&status) {
            if hop >= MAX_REDIRECTS {
                return None;
            }
            let location = response
                .headers()
                .get(ureq::http::header::LOCATION)?
                .to_str()
                .ok()?;
            let next_url = resolve_redirect_url(&current_url, location)?;
            let next_uri = parse_http_uri(&next_url)?;
            if !same_origin(&current_uri, &next_uri) {
                headers.retain(|(name, _)| !is_auth_header(name));
            }
            current_url = next_url;
            continue;
        }

        if !(200..300).contains(&status) {
            return None;
        }
        let content_type = response
            .headers()
            .get(ureq::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())?;
        if !is_image_content_type(content_type) {
            return None;
        }
        let bytes = response
            .body_mut()
            .with_config()
            .limit(MAX_IMAGE_BYTES)
            .read_to_vec()
            .ok()?;
        if bytes.is_empty() {
            return None;
        }
        return Some(bytes);
    }
    None
}

/// Album cover color palette extractor for the ambient gradient mesh backdrop.
#[module]
pub struct CoverPalette;

#[module]
impl CoverPalette {
    /// Fetches a cover image and returns a JSON object `{ "ok": bool, "colors": [[r,g,b] x4], "hex": [...] }` with normalized 0..1 ambient mesh colors clamped for white-text readability. Cached in memory per URL; never panics on network or decode failures.
    pub async fn extract(url: String, headers_json: String) -> String {
        let trimmed = url.trim().to_owned();
        if trimmed.is_empty() {
            return fallback_json();
        }
        if let Some(hit) = cache_get(&trimmed) {
            return hit;
        }
        let url_key = trimmed.clone();
        run_on_thread(move || {
            match fetch_cover_bytes(&url_key, &headers_json)
                .and_then(|bytes| extract_palette_from_bytes(&bytes))
            {
                Some(colors) => {
                    let json = palette_response_json(true, &colors);
                    cache_put(&url_key, &json);
                    json
                }
                None => fallback_json(),
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    fn parse_response(json: &str) -> (bool, Vec<[f32; 3]>) {
        let value: serde_json::Value = serde_json::from_str(json).expect("valid json");
        let ok = value["ok"].as_bool().expect("ok flag");
        let colors = value["colors"]
            .as_array()
            .expect("colors array")
            .iter()
            .map(|entry| {
                let channels = entry.as_array().expect("color triple");
                assert_eq!(channels.len(), 3);
                [
                    channels[0].as_f64().expect("r") as f32,
                    channels[1].as_f64().expect("g") as f32,
                    channels[2].as_f64().expect("b") as f32,
                ]
            })
            .collect();
        (ok, colors)
    }

    fn make_cover_png(left: [u8; 3], right: [u8; 3], width: u32, height: u32) -> Vec<u8> {
        let mut image = image::RgbImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                let pixel = if x * 5 < width * 3 { left } else { right };
                image.put_pixel(x, y, image::Rgb(pixel));
            }
        }
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .expect("encode png");
        cursor.into_inner()
    }

    #[test]
    fn warm_amber_and_deep_brown_cover_produces_warm_palette() {
        let png = make_cover_png([214, 128, 30], [58, 32, 16], 48, 48);
        let palette = extract_palette_from_bytes(&png).expect("png decodes");
        let (ok, colors) = parse_response(&palette_response_json(true, &palette));
        assert!(ok);
        assert_eq!(colors.len(), 4);
        for color in &colors {
            for channel in color {
                assert!(
                    (0.0..=1.0).contains(channel),
                    "channel out of range: {color:?}"
                );
            }
            assert!(luma(*color) <= MAX_LUMA + 0.001, "too bright: {color:?}");
        }
        let has_amber = colors
            .iter()
            .any(|color| color[0] >= 0.35 && color[2] <= 0.20 && color[0] - color[2] >= 0.20);
        let has_brown = colors.iter().any(|color| {
            color[0] < 0.32 && color[1] < 0.25 && color[0] > color[2] && color[0] > 0.15
        });
        assert!(has_amber, "expected a warm amber color in {colors:?}");
        assert!(has_brown, "expected a deep brown color in {colors:?}");
        for i in 0..4 {
            for j in (i + 1)..4 {
                assert!(
                    rgb_distance(colors[i], colors[j]) >= MIN_COLOR_DISTANCE - 0.005,
                    "colors {i} and {j} too similar: {:?} vs {:?}",
                    colors[i],
                    colors[j]
                );
            }
        }
    }

    #[test]
    fn pure_white_cover_is_clamped_to_dark_room_luminance() {
        let png = make_cover_png([255, 255, 255], [255, 255, 255], 32, 32);
        let palette = extract_palette_from_bytes(&png).expect("png decodes");
        for color in palette {
            assert!(
                color[0] <= 0.40 && color[1] <= 0.40 && color[2] <= 0.40,
                "white cover must be darkened: {color:?}"
            );
            assert!(
                luma(color) <= 0.28,
                "white cover must clamp to readable dark-room luminance: {color:?}"
            );
            assert!(
                luma(color) >= 0.08,
                "palette must never collapse to black: {color:?}"
            );
        }
        for i in 0..4 {
            for j in (i + 1)..4 {
                assert!(
                    rgb_distance(palette[i], palette[j]) >= MIN_COLOR_DISTANCE - 0.005,
                    "mono palette colors {i} and {j} too similar: {:?} vs {:?}",
                    palette[i],
                    palette[j]
                );
            }
        }
    }

    #[test]
    fn pure_black_cover_is_lifted_above_the_dark_floor() {
        let png = make_cover_png([0, 0, 0], [0, 0, 0], 24, 24);
        let palette = extract_palette_from_bytes(&png).expect("png decodes");
        for color in palette {
            assert!(
                luma(color) >= MIN_LUMA - 0.01,
                "black cover must be lifted to stay visible: {color:?}"
            );
        }
    }

    #[test]
    fn malformed_bytes_and_invalid_urls_return_safe_fallback() {
        assert!(extract_palette_from_bytes(b"not an image").is_none());
        let fallback = fallback_json();
        let (ok, colors) = parse_response(&fallback);
        assert!(!ok);
        assert_eq!(colors.len(), 4);
        for (index, color) in colors.iter().enumerate() {
            let expected = FALLBACK_COLORS[index];
            for channel in 0..3 {
                assert!((color[channel] - expected[channel]).abs() < 1e-4);
            }
            assert!(luma(*color) <= 0.30);
        }
        assert!(fetch_cover_bytes("file:///etc/passwd", "{}").is_none());
        assert!(fetch_cover_bytes("", "{}").is_none());
        assert!(fetch_cover_bytes("ftp://example.com/cover.png", "{}").is_none());
    }

    #[test]
    fn header_parsing_filters_invalid_names_and_values() {
        let headers = parse_headers_json(
            r#"{
                "Authorization": "MediaBrowser Token=\"abc\"",
                "X-Emby-Token": "secret-token",
                "Bad\r\nName": "value",
                "X-Line-Break": "line\r\nbreak",
                "X-Empty": ""
            }"#,
        );
        assert_eq!(
            headers,
            vec![
                (
                    "Authorization".to_owned(),
                    "MediaBrowser Token=\"abc\"".to_owned()
                ),
                ("X-Emby-Token".to_owned(), "secret-token".to_owned()),
            ]
        );
        assert!(parse_headers_json("not json").is_empty());
    }

    #[test]
    fn palette_cache_is_bounded_and_evicts_least_recently_used() {
        let mut cache = PaletteCache::default();
        let total = MAX_CACHE_ENTRIES + 5;
        for index in 0..total {
            let key = format!("cover-{index}");
            cache.put(&key, &format!("{{\"k\":{index}}}"));
        }
        assert_eq!(cache.entries.len(), MAX_CACHE_ENTRIES);
        assert!(cache.get("cover-0").is_none());
        assert!(cache.get("cover-4").is_none());
        assert!(cache.get("cover-5").is_some());
        // Touching the oldest live entry makes the next-least-recent one the eviction target.
        assert!(cache.get("cover-5").is_some());
        cache.put("cover-new", "{}");
        assert!(cache.entries.len() <= MAX_CACHE_ENTRIES);
        assert!(cache.get("cover-5").is_some());
        assert!(cache.get("cover-6").is_none());
        assert!(cache.get("cover-new").is_some());
    }

    #[test]
    fn rejects_non_image_content_types_and_accepts_image_media_types() {
        assert!(is_image_content_type("image/png"));
        assert!(is_image_content_type("IMAGE/WebP; charset=binary"));
        assert!(is_image_content_type(" image/jpeg ; q=0.9"));
        assert!(!is_image_content_type("text/html; charset=utf-8"));
        assert!(!is_image_content_type("application/json"));
        assert!(!is_image_content_type("image/"));
        assert!(!is_image_content_type(""));
    }

    #[test]
    fn decode_limits_cap_dimensions_and_allocation() {
        let limits = image_decode_limits();
        assert_eq!(limits.max_image_width, Some(MAX_IMAGE_DIMENSION));
        assert_eq!(limits.max_image_height, Some(MAX_IMAGE_DIMENSION));
        assert_eq!(limits.max_alloc, Some(MAX_IMAGE_ALLOC_BYTES));
    }

    #[test]
    fn rejects_oversized_dimensions_and_non_image_bytes() {
        let oversized = make_cover_png([20, 120, 200], [10, 60, 100], MAX_IMAGE_DIMENSION + 1, 1);
        assert!(
            extract_palette_from_bytes(&oversized).is_none(),
            "image wider than the decode limit must be rejected"
        );
        assert!(extract_palette_from_bytes(b"<html><body>not an image</body></html>").is_none());
        assert!(extract_palette_from_bytes(b"{\"error\":\"unauthorized\"}").is_none());
        let mut oversized_body = vec![0u8; MAX_IMAGE_BYTES as usize + 1];
        oversized_body[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        assert!(extract_palette_from_bytes(&oversized_body).is_none());
    }

    #[test]
    fn strips_auth_headers_only_when_redirect_changes_origin() {
        let current: ureq::http::Uri = "https://music.example.test:8443/Items/1/Images/Primary"
            .parse()
            .expect("valid uri");
        let same_origin_target: ureq::http::Uri = "https://music.example.test:8443/covers/1.png"
            .parse()
            .expect("valid uri");
        let different_host: ureq::http::Uri = "https://cdn.example.test/covers/1.png"
            .parse()
            .expect("valid uri");
        let different_scheme: ureq::http::Uri = "http://music.example.test:8443/covers/1.png"
            .parse()
            .expect("valid uri");
        assert!(same_origin(&current, &same_origin_target));
        assert!(!same_origin(&current, &different_host));
        assert!(!same_origin(&current, &different_scheme));

        let mut headers = vec![
            ("Authorization".to_owned(), "Token secret".to_owned()),
            ("X-Emby-Token".to_owned(), "secret".to_owned()),
            ("X-Request-Id".to_owned(), "1".to_owned()),
        ];
        headers.retain(|(name, _)| !is_auth_header(name));
        assert_eq!(headers, vec![("X-Request-Id".to_owned(), "1".to_owned())]);

        assert_eq!(
            resolve_redirect_url(
                "https://music.example.test/Items/1/Images/Primary",
                "/covers/2.png"
            )
            .as_deref(),
            Some("https://music.example.test/covers/2.png")
        );
        assert!(parse_http_uri("file:///etc/passwd").is_none());
        assert!(parse_http_uri("https://user@music.example.test/cover.png").is_none());
        assert_eq!(
            resolve_redirect_url(
                "https://music.example.test/cover.png",
                "//cdn.example.test/x.png"
            )
            .as_deref(),
            Some("https://cdn.example.test/x.png")
        );
    }
}
