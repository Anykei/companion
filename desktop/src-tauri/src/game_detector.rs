use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[path = "game_locator.rs"]
mod game_locator;
pub(super) use game_locator::{
    AutoDetector, AutoEvent, FrameBounds, FrameEvidence, GameScene, locate_bgra,
};

const MIN_SAMPLE_INTERVAL_MS: u64 = 500;
const MAX_SAMPLE_INTERVAL_MS: u64 = 900;
const REARM_INTERVAL_MS: u64 = 3_000;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Classification {
    Clear,
    Win,
    Loss,
    Unknown,
}

#[derive(Default)]
pub(super) struct Detector {
    last_frame: Option<(u64, u64)>,
    neutral_started: Option<u64>,
    neutral_count: u8,
    outcome: Option<Classification>,
    armed: bool,
    latched: bool,
}

impl Detector {
    /// Discard evidence at a pause, geometry change or match binding change.
    /// A reported banner still needs continuous, verified neutral frames.
    pub(super) fn reset(&mut self) {
        *self = Self {
            latched: self.latched,
            ..Self::default()
        };
    }

    pub(super) fn observe(
        &mut self,
        millis: u64,
        frame_id: u64,
        classification: Classification,
    ) -> Option<Classification> {
        if let Some((previous, last_id)) = self.last_frame {
            let elapsed = millis.checked_sub(previous)?;
            if frame_id <= last_id || elapsed < MIN_SAMPLE_INTERVAL_MS {
                return None;
            }
            if elapsed > MAX_SAMPLE_INTERVAL_MS {
                self.reset();
            }
        }
        self.last_frame = Some((millis, frame_id));

        if classification == Classification::Clear {
            self.outcome = None;
            let neutral_started = *self.neutral_started.get_or_insert(millis);
            self.neutral_count = self.neutral_count.saturating_add(1);
            let (duration, count) = if self.latched {
                (REARM_INTERVAL_MS, 7)
            } else {
                (MIN_SAMPLE_INTERVAL_MS, 2)
            };
            if millis - neutral_started >= duration && self.neutral_count >= count {
                self.latched = false;
                self.armed = true;
            }
            return None;
        }

        self.neutral_started = None;
        self.neutral_count = 0;
        if classification == Classification::Unknown || !self.armed {
            self.outcome = None;
            return None;
        }

        if self.outcome.replace(classification) == Some(classification) {
            self.outcome = None;
            self.armed = false;
            self.latched = true;
            return Some(classification);
        }
        None
    }
}

const MASK_WIDTH: usize = 96;
const MASK_HEIGHT: usize = 24;
const MAX_PIXELS: usize = 1_500_000;
const MIN_CONTRAST: u8 = 58;
const MAX_SHAPE_DISTANCE: f32 = 0.34;
const MIN_SECOND_PLACE_MARGIN: f32 = 0.08;

#[derive(Clone, Copy, Serialize)]
pub(super) struct Reading {
    pub(super) classification: Classification,
    pub(super) contrast: Option<u8>,
    pub(super) contrast_suitable: Option<bool>,
}

struct GlyphMask {
    aspect: f32,
    coverage: Vec<u8>,
}

impl GlyphMask {
    fn distance(&self, template: &Self) -> f32 {
        if (self.aspect / template.aspect - 1.0).abs() > 0.15 {
            return 1.0;
        }
        let mut columns = [(0_u32, 0_u32); MASK_WIDTH];
        for (x, (&observed, &expected)) in self.coverage.iter().zip(&template.coverage).enumerate()
        {
            let (difference, union) = &mut columns[x % MASK_WIDTH];
            *difference += u32::from(observed.abs_diff(expected));
            *union += u32::from(observed.max(expected));
        }
        let compare = |region: &[(u32, u32)]| {
            let (difference, union) = region.iter().fold((0, 0), |(difference, union), (d, u)| {
                (difference + d, union + u)
            });
            difference as f32 / union.max(1) as f32
        };
        // A single substituted letter is easily hidden by an otherwise identical long word.
        // Compare overlapping sections approximately one letter wide as well as the whole word.
        let worst_section = columns
            .windows(16)
            .step_by(4)
            .map(compare)
            .fold(0.0_f32, f32::max);
        compare(&columns).max(worst_section * 0.90)
    }
}

/// This profile recognises the complete heading on the supplied synthetic test stand.
/// It performs no general OCR and is never applied to the experimental game profile.
pub(super) fn classify_bgra(width: u32, height: u32, stride: usize, pixels: &[u8]) -> Reading {
    let (mask, contrast, contrast_suitable) =
        extract_mask(width as usize, height as usize, stride, pixels, true);
    let classification = mask.as_ref().map_or(Classification::Unknown, classify_mask);
    Reading {
        classification,
        contrast,
        contrast_suitable,
    }
}

fn classify_mask(mask: &GlyphMask) -> Classification {
    let mut scores = [
        (1.0_f32, Classification::Clear),
        (1.0, Classification::Win),
        (1.0, Classification::Loss),
    ];
    for (distance, classification) in &mut scores {
        for (_, template) in templates()
            .iter()
            .filter(|(label, _)| label == classification)
        {
            *distance = (*distance).min(mask.distance(template));
        }
    }
    scores.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    if scores[0].0 <= MAX_SHAPE_DISTANCE && scores[1].0 - scores[0].0 >= MIN_SECOND_PLACE_MARGIN {
        scores[0].1
    } else {
        Classification::Unknown
    }
}

fn luminance(blue: u8, green: u8, red: u8) -> u8 {
    ((54 * u32::from(red) + 183 * u32::from(green) + 19 * u32::from(blue) + 128) >> 8) as u8
}

fn percentile(histogram: &[usize; 256], pixels: usize, percent: usize) -> u8 {
    let target = pixels * percent / 100;
    let mut seen = 0;
    for (shade, count) in histogram.iter().enumerate() {
        seen += count;
        if seen > target {
            return shade as u8;
        }
    }
    u8::MAX
}

fn extract_mask(
    width: usize,
    height: usize,
    stride: usize,
    pixels: &[u8],
    bgra: bool,
) -> (Option<GlyphMask>, Option<u8>, Option<bool>) {
    if width < 60
        || height < 18
        || height > MAX_PIXELS / width
        || !(3.2..=8.5).contains(&(width as f32 / height as f32))
        || stride < width * 4
        || !stride
            .checked_mul(height - 1)
            .and_then(|n| n.checked_add(width * 4))
            .is_some_and(|len| len <= pixels.len())
    {
        return (None, None, None);
    }

    let mut tones = Vec::with_capacity(width * height);
    let mut histogram = [0; 256];
    for y in 0..height {
        for pixel in pixels[y * stride..y * stride + width * 4].chunks_exact(4) {
            let shade = if bgra {
                luminance(pixel[0], pixel[1], pixel[2])
            } else {
                luminance(pixel[2], pixel[1], pixel[0])
            };
            tones.push(shade);
            histogram[usize::from(shade)] += 1;
        }
    }
    let background = percentile(&histogram, tones.len(), 40);
    let contrast = percentile(&histogram, tones.len(), 99).saturating_sub(background);
    if background >= 85 || contrast < MIN_CONTRAST {
        return (None, Some(contrast), Some(false));
    }
    let threshold = background.saturating_add((u16::from(contrast) * 55 / 100).max(44) as u8);
    let mask = normalized_text(width, height, &tones, threshold);
    (mask, Some(contrast), Some(true))
}

fn normalized_text(width: usize, height: usize, tones: &[u8], threshold: u8) -> Option<GlyphMask> {
    // Drop the long continuous horizontal and vertical strokes of the test rectangle.
    let bright = |sample: u8| sample >= threshold;
    let row_is_border = tones
        .chunks_exact(width)
        .map(|row| row.iter().filter(|&&sample| bright(sample)).count() * 100 >= width * 82)
        .collect::<Vec<_>>();
    let col_is_border = (0..width)
        .map(|x| {
            (0..height)
                .filter(|&y| bright(tones[y * width + x]))
                .count()
                * 100
                >= height * 82
        })
        .collect::<Vec<_>>();
    let ink =
        |x: usize, y: usize| !row_is_border[y] && !col_is_border[x] && bright(tones[y * width + x]);

    let (mut left, mut right, mut top, mut bottom) = (width, 0, height, 0);
    for y in 0..height {
        for x in 0..width {
            if ink(x, y) {
                left = left.min(x);
                right = right.max(x);
                top = top.min(y);
                bottom = bottom.max(y);
            }
        }
    }
    if left >= right || top >= bottom {
        return None;
    }

    let (text_width, text_height) = (right + 1 - left, bottom + 1 - top);
    let centered = (left + right).abs_diff(width - 1) * 100 <= width * 22
        && (top + bottom).abs_diff(height - 1) * 100 <= height * 27;
    if !centered
        || text_width < 20
        || text_height < 9
        || !(14..=86).contains(&(text_width * 100 / width))
        || !(17..=76).contains(&(text_height * 100 / height))
    {
        return None;
    }

    Some(sample_mask(left, top, text_width, text_height, ink))
}

fn sample_mask(
    left: usize,
    top: usize,
    text_width: usize,
    text_height: usize,
    ink: impl Fn(usize, usize) -> bool,
) -> GlyphMask {
    let mut coverage = Vec::with_capacity(MASK_WIDTH * MASK_HEIGHT);
    for y in 0..MASK_HEIGHT {
        for x in 0..MASK_WIDTH {
            let mut covered = 0;
            for sy in [1, 3, 5] {
                for sx in [1, 3, 5] {
                    let source_x = left + (6 * x + sx) * text_width / (6 * MASK_WIDTH);
                    let source_y = top + (6 * y + sy) * text_height / (6 * MASK_HEIGHT);
                    covered += u8::from(ink(source_x, source_y));
                }
            }
            coverage.push(covered);
        }
    }
    GlyphMask {
        aspect: text_width as f32 / text_height as f32,
        coverage,
    }
}

#[derive(Deserialize)]
struct SheetEntry {
    label: Classification,
    width: u32,
    height: u32,
    y: u32,
}

fn sheets(png: &[u8], index: &str) -> (image::RgbaImage, Vec<SheetEntry>) {
    let image = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .expect("valid embedded detector profile PNG")
        .to_rgba8();
    let entries = serde_json::from_str(index).expect("valid embedded detector profile regions");
    (image, entries)
}

fn templates() -> &'static [(Classification, GlyphMask)] {
    static TEMPLATES: OnceLock<Vec<(Classification, GlyphMask)>> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        let (sheet, entries) = sheets(
            include_bytes!("../resources/game_detector/reference.png"),
            include_str!("../resources/game_detector/reference.json"),
        );
        entries
            .into_iter()
            .filter_map(|entry| {
                let frame =
                    image::imageops::crop_imm(&sheet, 0, entry.y, entry.width, entry.height)
                        .to_image();
                let (mask, ..) = extract_mask(
                    entry.width as usize,
                    entry.height as usize,
                    entry.width as usize * 4,
                    frame.as_raw(),
                    false,
                );
                mask.map(|mask| (entry.label, mask))
            })
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[derive(Deserialize)]
    struct Sequence {
        case: String,
        events: Vec<Observation>,
        expected_candidates: Vec<(u64, Classification)>,
    }

    #[derive(Deserialize)]
    struct Observation(u64, String, #[serde(default)] Option<u64>);

    #[test]
    fn matches_all_twenty_temporal_sequences() {
        let cases: Vec<Sequence> = serde_json::from_str(include_str!(
            "../../../tests/fixtures/game_detector_sequences.json"
        ))
        .unwrap();
        assert_eq!(cases.len(), 20);
        for case in cases {
            let mut detector = Detector::default();
            let mut paused = false;
            let mut candidates = Vec::new();
            for (index, Observation(time, signal, frame)) in case.events.into_iter().enumerate() {
                match signal.as_str() {
                    "stop" => break,
                    "pause" | "resume" => {
                        paused = signal == "pause";
                        detector.reset();
                        continue;
                    }
                    "reset" | "next" => {
                        detector.reset();
                        continue;
                    }
                    _ if paused => continue,
                    _ => {}
                }
                let class = serde_json::from_value(serde_json::Value::String(signal)).unwrap();
                if let Some(outcome) = detector.observe(time, frame.unwrap_or(index as u64), class)
                {
                    candidates.push((time, outcome));
                }
            }
            assert_eq!(candidates, case.expected_candidates, "{}", case.case);
        }
    }

    #[test]
    fn recognizes_all_held_out_stand_crops_in_native_bgra_with_row_padding() {
        const PNG: &[u8] = include_bytes!("../../../tests/fixtures/game_detector_samples.png");
        const INDEX: &str = include_str!("../../../tests/fixtures/game_detector_samples.json");
        assert_eq!(templates().len(), 6);
        assert_eq!(verify_sheet(PNG, INDEX), 32);
    }

    #[test]
    fn rejects_different_words_and_recognizes_scaled_captions() {
        assert_eq!(
            verify_sheet(
                include_bytes!("../../../tests/fixtures/game_detector_extra.png"),
                include_str!("../../../tests/fixtures/game_detector_extra.json"),
            ),
            19
        );
    }

    fn verify_sheet(png: &[u8], index: &str) -> usize {
        let (sheet, entries) = sheets(png, index);
        let mut elapsed = Vec::new();
        let mut mismatches = Vec::new();
        for (index, entry) in entries.into_iter().enumerate() {
            let frame =
                image::imageops::crop_imm(&sheet, 0, entry.y, entry.width, entry.height).to_image();
            let stride = entry.width as usize * 4 + 8;
            let mut bgra = Vec::with_capacity(stride * entry.height as usize);
            for row in frame.rows() {
                for pixel in row {
                    bgra.extend_from_slice(&[pixel.0[2], pixel.0[1], pixel.0[0], pixel.0[3]]);
                }
                bgra.extend_from_slice(&[255; 8]);
            }
            let started = Instant::now();
            let reading = classify_bgra(entry.width, entry.height, stride, &bgra);
            elapsed.push(started.elapsed().as_micros());
            if reading.classification != entry.label {
                mismatches.push((index, reading.classification, entry.label, reading.contrast));
            }
        }
        assert_eq!(
            mismatches,
            [],
            "(crop index, actual label, expected label, contrast)"
        );
        elapsed.sort_unstable();
        println!(
            "{} BGRA frames, classifier p50 {} µs / p95 {} µs",
            elapsed.len(),
            elapsed[elapsed.len() / 2],
            elapsed[(elapsed.len() * 95).div_ceil(100) - 1]
        );
        elapsed.len()
    }

    #[test]
    fn rejects_invalid_buffers_and_unknown_is_not_a_neutral_frame() {
        assert_eq!(
            classify_bgra(660, 120, 10, &[0; 4096]).classification,
            Classification::Unknown
        );
        assert_eq!(
            classify_bgra(660, 120, usize::MAX, &[0; 4096]).contrast,
            None
        );
        assert_eq!(
            classify_bgra(110, 20, 440, &[0; 8800]).contrast_suitable,
            Some(false)
        );
        let mut detector = Detector::default();
        use Classification::*;
        assert_eq!(detector.observe(0, 0, Clear), None);
        assert_eq!(detector.observe(500, 1, Unknown), None);
        assert_eq!(detector.observe(1000, 2, Win), None);
        assert_eq!(detector.observe(1500, 3, Win), None);
    }
}
