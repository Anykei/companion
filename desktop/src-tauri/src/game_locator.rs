use super::{Classification, GlyphMask, luminance, sample_mask};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

const INK: u8 = 160;
const MAX_PIXELS: usize = 20_000_000;
const MIN_INTERVAL: u64 = 500;
const MAX_INTERVAL: u64 = 1_500;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::desktop) enum GameScene {
    Menu,
    Start,
    Live,
    Result,
    Replay,
    #[default]
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(in crate::desktop) struct FrameBounds {
    pub(in crate::desktop) x: u32,
    pub(in crate::desktop) y: u32,
    pub(in crate::desktop) width: u32,
    pub(in crate::desktop) height: u32,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub(in crate::desktop) struct FrameEvidence {
    pub(in crate::desktop) scene: GameScene,
    pub(in crate::desktop) classification: Classification,
    pub(in crate::desktop) bounds: Option<FrameBounds>,
    pub(in crate::desktop) contrast: Option<u8>,
}

impl FrameEvidence {
    fn unknown(scene: GameScene) -> Self {
        Self {
            scene,
            classification: Classification::Unknown,
            bounds: None,
            contrast: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::desktop) enum AutoEvent {
    Started,
    Outcome(Classification),
}

#[derive(Default)]
enum Round {
    #[default]
    Unproven,
    Menu,
    Entry {
        live: Option<FrameBounds>,
    },
    Active {
        result: Option<(Classification, FrameBounds)>,
    },
    Finished,
}

#[derive(Default)]
pub(in crate::desktop) struct AutoDetector {
    last: Option<(u64, u64)>,
    round: Round,
}

impl AutoDetector {
    pub(in crate::desktop) fn reset(&mut self) {
        *self = Self::default();
    }

    pub(in crate::desktop) fn observe(
        &mut self,
        millis: u64,
        frame_id: u64,
        evidence: FrameEvidence,
    ) -> Option<AutoEvent> {
        if let Some((previous, last_id)) = self.last {
            let elapsed = millis.checked_sub(previous)?;
            if frame_id <= last_id || elapsed < MIN_INTERVAL {
                return None;
            }
            if elapsed > MAX_INTERVAL {
                self.round = Round::Unproven;
            }
        }
        self.last = Some((millis, frame_id));

        match (&mut self.round, evidence.scene, evidence.bounds) {
            (_, GameScene::Replay, _) => self.round = Round::Unproven,
            (_, GameScene::Menu, Some(_)) => self.round = Round::Menu,
            (Round::Menu, GameScene::Start, Some(_)) => self.round = Round::Entry { live: None },
            (Round::Entry { live }, GameScene::Live, Some(bounds)) => {
                if live
                    .replace(bounds)
                    .is_some_and(|earlier| stable(earlier, bounds))
                {
                    self.round = Round::Active { result: None };
                    return Some(AutoEvent::Started);
                }
            }
            (Round::Entry { live }, GameScene::Start | GameScene::Unknown, _) => *live = None,
            (Round::Menu | Round::Entry { .. }, GameScene::Result | GameScene::Live, _) => {
                self.round = Round::Unproven;
            }
            (Round::Active { result }, GameScene::Result, Some(bounds))
                if matches!(
                    evidence.classification,
                    Classification::Win | Classification::Loss
                ) =>
            {
                let class = evidence.classification;
                let same = result
                    .replace((class, bounds))
                    .is_some_and(|(previous, location)| {
                        class == previous && stable(location, bounds)
                    });
                if same {
                    self.round = Round::Finished;
                    return Some(AutoEvent::Outcome(class));
                }
            }
            (Round::Active { result }, _, _) => *result = None,
            _ => {}
        }
        None
    }
}

fn stable(first: FrameBounds, second: FrameBounds) -> bool {
    let (a, b) = (Box2::from(first), Box2::from(second));
    let width = a.right.min(b.right).saturating_sub(a.left.max(b.left));
    let height = a.bottom.min(b.bottom).saturating_sub(a.top.max(b.top));
    let intersection = width as u64 * height as u64;
    let area = (a.width() as u64 * a.height() as u64).max(b.width() as u64 * b.height() as u64);
    area > 0 && intersection >= area.saturating_mul(72) / 100
}

#[derive(Clone, Copy, Debug)]
struct Box2 {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
}

impl Box2 {
    fn point(x: usize, y: usize) -> Self {
        Self {
            left: x,
            top: y,
            right: x + 1,
            bottom: y + 1,
        }
    }
    fn width(self) -> usize {
        self.right - self.left
    }
    fn height(self) -> usize {
        self.bottom - self.top
    }
    fn mid(self) -> usize {
        self.left + self.width() / 2
    }
    fn extend(&mut self, pixel: Self) {
        self.left = self.left.min(pixel.left);
        self.top = self.top.min(pixel.top);
        self.right = self.right.max(pixel.right);
        self.bottom = self.bottom.max(pixel.bottom);
    }
}

impl From<FrameBounds> for Box2 {
    fn from(rect: FrameBounds) -> Self {
        let (x, y) = (rect.x as usize, rect.y as usize);
        Self {
            left: x,
            top: y,
            right: x + rect.width as usize,
            bottom: y + rect.height as usize,
        }
    }
}

impl From<Box2> for FrameBounds {
    fn from(rect: Box2) -> Self {
        Self {
            x: rect.left as u32,
            y: rect.top as u32,
            width: rect.width() as u32,
            height: rect.height() as u32,
        }
    }
}

struct Frame<'a> {
    width: usize,
    height: usize,
    stride: usize,
    pixels: &'a [u8],
    bgra: bool,
}

impl Frame<'_> {
    fn shade(&self, x: usize, y: usize) -> u8 {
        let begin = y * self.stride + x * 4;
        let pixel = &self.pixels[begin..begin + 3];
        if self.bgra {
            luminance(pixel[0], pixel[1], pixel[2])
        } else {
            luminance(pixel[2], pixel[1], pixel[0])
        }
    }

    fn fit(&self, rect: Box2) -> Option<Box2> {
        let mut fitted: Option<Box2> = None;
        for y in rect.top..rect.bottom {
            for x in rect.left..rect.right {
                if self.shade(x, y) >= INK {
                    let point = Box2::point(x, y);
                    if let Some(bounds) = &mut fitted {
                        bounds.extend(point);
                    } else {
                        fitted = Some(point);
                    }
                }
            }
        }
        fitted
    }

    fn mask(&self, rect: Box2) -> GlyphMask {
        sample_mask(rect.left, rect.top, rect.width(), rect.height(), |x, y| {
            self.shade(x, y) >= INK
        })
    }
}

struct Component {
    bounds: Box2,
    area: usize,
}

fn components(frame: &Frame<'_>, step: usize) -> Vec<Component> {
    let (width, height) = (frame.width.div_ceil(step), frame.height.div_ceil(step));
    let mut bits = vec![false; width * height];
    for (y, row) in bits.chunks_exact_mut(width).enumerate() {
        for (x, ink) in row.iter_mut().enumerate() {
            let source_x = (x * step + step / 2).min(frame.width - 1);
            let source_y = (y * step + step / 2).min(frame.height - 1);
            *ink = frame.shade(source_x, source_y) >= INK;
        }
    }

    let mut result = Vec::new();
    let mut pending = Vec::new();
    for seed in 0..bits.len() {
        if !bits[seed] {
            continue;
        }
        bits[seed] = false;
        pending.push(seed);
        let mut area = 0;
        let mut bounds = Box2::point(seed % width, seed / width);
        while let Some(index) = pending.pop() {
            let (x, y) = (index % width, index / width);
            area += 1;
            bounds.extend(Box2::point(x, y));
            for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                    let neighbor = ny * width + nx;
                    if bits[neighbor] {
                        bits[neighbor] = false;
                        pending.push(neighbor);
                    }
                }
            }
        }
        if area >= 2 && bounds.height() * 7 >= bounds.width() && bounds.height() <= height / 7 {
            result.push(Component { bounds, area });
        }
        if result.len() > 2_500 {
            return Vec::new();
        }
    }
    result
}

fn lines(components: &[Component]) -> Vec<Box2> {
    let mut rows: Vec<Vec<Box2>> = Vec::new();
    let glyphs = components
        .iter()
        .filter(|item| item.bounds.height() >= 5 && item.area > 8);
    for item in glyphs {
        let glyph = item.bounds;
        let row = rows.iter_mut().find(|row| {
            let first = row[0];
            let max_height = first.height().max(glyph.height());
            first.bottom.abs_diff(glyph.bottom) * 4 <= max_height
                && first.height().abs_diff(glyph.height()) * 3 <= max_height
        });
        if let Some(row) = row {
            row.push(glyph);
        } else {
            rows.push(vec![glyph]);
        }
    }
    let mut result = Vec::new();
    for mut row in rows {
        row.sort_unstable_by_key(|letter| letter.left);
        let Some(first) = row.first().copied() else {
            continue;
        };
        let mut line = first;
        for glyph in row.into_iter().skip(1) {
            let gap = glyph.left.saturating_sub(line.right);
            if gap * 100 > 90 * line.height().max(glyph.height()) {
                result.push(line);
                line = glyph;
            } else {
                line.extend(glyph);
            }
        }
        result.push(line);
    }

    for line in &mut result {
        let accent_gap = line.height().div_ceil(3);
        let accents = components
            .iter()
            .filter(|part| {
                let rect = part.bounds;
                rect.bottom <= line.top
                    && line.top - rect.bottom <= accent_gap
                    && rect.height() <= line.height() / 3
                    && rect.width() <= line.height()
                    && rect.left >= line.left
                    && rect.right <= line.right
            })
            .map(|part| part.bounds.top)
            .min();
        if let Some(top) = accents {
            line.top = top;
        }
    }
    result.retain(|line| line.width() >= 15 && line.width() * 2 >= line.height() * 3);
    result
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Word {
    Quick,
    InBattle,
    Results,
    Win,
    Loss,
    Replay,
    Observer,
    Lobby,
    Queue,
    Preparation,
    EnterBattle,
}

#[derive(Deserialize)]
struct Reference {
    kind: Word,
    width: usize,
    height: usize,
    y: usize,
}

fn templates() -> &'static [(Word, GlyphMask)] {
    static TEMPLATES: OnceLock<Vec<(Word, GlyphMask)>> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        let png = include_bytes!("../resources/game_detector/auto-reference.png");
        let index = include_str!("../resources/game_detector/auto-reference.json");
        let image = image::load_from_memory_with_format(png, image::ImageFormat::Png)
            .expect("valid embedded full-frame profile templates")
            .to_rgba8();
        let frame = Frame {
            width: image.width() as usize,
            height: image.height() as usize,
            stride: image.width() as usize * 4,
            pixels: image.as_raw(),
            bgra: false,
        };
        let entries: Vec<Reference> =
            serde_json::from_str(index).expect("valid embedded profile index");
        entries
            .into_iter()
            .filter_map(|entry| {
                let box2 = Box2 {
                    left: 0,
                    top: entry.y,
                    right: entry.width,
                    bottom: entry.y + entry.height,
                };
                frame.fit(box2).map(|rect| (entry.kind, frame.mask(rect)))
            })
            .collect()
    })
}

fn word(mask: &GlyphMask, height: usize) -> Option<Word> {
    let ranked = templates()
        .iter()
        .map(|(kind, template)| (*kind, mask.distance(template)));
    let (kind, best) = ranked.clone().min_by(|a, b| a.1.total_cmp(&b.1))?;
    let alternate = ranked
        .filter(|alternative| alternative.0 != kind)
        .map(|pair| pair.1)
        .fold(1.0_f32, f32::min);
    // At small size the accent and stems of this long neutral label rasterize unevenly.
    // Outcome and match-boundary templates still use the same threshold at every size.
    let limit = if kind == Word::Quick && height <= 14 {
        0.43
    } else {
        0.37
    };
    (best <= limit && alternate >= best + 0.08).then_some(kind)
}

fn paired(
    frame: &Frame<'_>,
    (anchor, a): (Word, Box2),
    (value, b): (Word, Box2),
) -> Option<FrameEvidence> {
    let classification = match (anchor, value) {
        (Word::Quick, Word::InBattle) => (GameScene::Live, Classification::Clear),
        (Word::Results, Word::Win) => (GameScene::Result, Classification::Win),
        (Word::Results, Word::Loss) => (GameScene::Result, Classification::Loss),
        (Word::Lobby, Word::Queue) => (GameScene::Menu, Classification::Unknown),
        (Word::Preparation, Word::EnterBattle) => (GameScene::Start, Classification::Unknown),
        _ => return None,
    };
    let gap = b.top.checked_sub(a.bottom)?;
    if gap == 0
        || gap >= b.height() * 2
        || a.mid().abs_diff(b.mid()) >= b.height()
        || b.height() * 10 <= 12 * a.height()
        || b.height() >= a.height() * 3
    {
        return None;
    }

    // Both elements must be on the same dark panel, with a quiet gap between the lines.
    let middle = (a.mid() + b.mid()) / 2;
    let inset = a.width().min(b.width()) / 4;
    let y = a.bottom + gap / 2;
    let background = [middle - inset, middle, middle + inset]
        .iter()
        .map(|&x| frame.shade(x, y))
        .max()
        .unwrap_or(u8::MAX);
    (background <= 95).then_some(FrameEvidence {
        scene: classification.0,
        classification: classification.1,
        bounds: Some(b.into()),
        contrast: Some(INK - background),
    })
}

/// Searches the complete authorized window in a thumbnail. Checks candidate line masks in the input pixels and
/// confirms the separate headings on the same panel. This profile covers only the supplied synthetic scenes.
pub(in crate::desktop) fn locate_bgra(
    width: u32,
    height: u32,
    stride: usize,
    pixels: &[u8],
) -> FrameEvidence {
    let (width, height) = (width as usize, height as usize);
    if width < 280
        || height < 160
        || height > MAX_PIXELS / width
        || stride < width * 4
        || stride
            .checked_mul(height - 1)
            .and_then(|offset| offset.checked_add(width * 4))
            .is_none_or(|length| length > pixels.len())
    {
        return FrameEvidence::unknown(GameScene::Unknown);
    }
    let frame = Frame {
        width,
        height,
        stride,
        pixels,
        bgra: true,
    };
    let step = width.div_ceil(1280).max(height.div_ceil(780));
    let trace = components(&frame, step);
    let regions = lines(&trace);
    let words: Vec<_> = regions
        .into_iter()
        .filter_map(|line| {
            let padding = step.saturating_sub(1);
            let estimate = Box2 {
                left: (line.left * step).saturating_sub(padding),
                top: (line.top * step).saturating_sub(padding),
                right: (line.right * step + padding).min(width),
                bottom: (line.bottom * step + padding).min(height),
            };
            let found = frame.fit(estimate)?;
            let value = word(&frame.mask(found), found.height())?;
            Some((value, found))
        })
        .collect();
    if words
        .iter()
        .any(|(label, _)| matches!(label, Word::Replay | Word::Observer))
    {
        return FrameEvidence::unknown(GameScene::Replay);
    }
    let frame = &frame;
    let mut pairs = words.iter().flat_map(|&anchor| {
        words
            .iter()
            .filter_map(move |&value| paired(frame, anchor, value))
    });
    let fallback = FrameEvidence::unknown(GameScene::Unknown);
    let answer = pairs.next().unwrap_or(fallback);
    if pairs.next().is_none() {
        answer
    } else {
        fallback
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Classification::*;
    use GameScene::*;
    use std::{path::PathBuf, time::Instant};

    fn observation(scene: GameScene, class: Classification, x: u32) -> FrameEvidence {
        FrameEvidence {
            scene,
            classification: class,
            bounds: Some(FrameBounds {
                x,
                y: 120,
                width: 130,
                height: 40,
            }),
            contrast: Some(125),
        }
    }

    fn replay(signals: &[(GameScene, Classification, u32)]) -> Vec<(usize, AutoEvent)> {
        let mut detector = AutoDetector::default();
        signals
            .iter()
            .enumerate()
            .filter_map(|(i, &(scene, class, x))| {
                detector
                    .observe(i as u64 * 640, i as u64, observation(scene, class, x))
                    .map(|event| (i, event))
            })
            .collect()
    }

    #[test]
    fn two_proven_rounds_without_user_actions_and_spawns_are_not_boundaries() {
        let rounds = [
            (Menu, Classification::Unknown, 100),
            (Start, Classification::Unknown, 100),
            (Live, Clear, 100),
            (Live, Clear, 101),
            (Live, Clear, 100),
            (Result, Win, 100),
            (Result, Win, 104),
            (Result, Win, 100),
            (Live, Clear, 103),
            (Live, Clear, 105),
            (Result, Loss, 103),
            (Result, Loss, 102),
            (Menu, Classification::Unknown, 300),
            (Start, Classification::Unknown, 302),
            (Live, Clear, 300),
            (Live, Clear, 301),
            (Result, Loss, 301),
            (Result, Loss, 304),
        ];
        assert_eq!(
            replay(&rounds),
            vec![
                (3, AutoEvent::Started),
                (6, AutoEvent::Outcome(Win)),
                (15, AutoEvent::Started),
                (17, AutoEvent::Outcome(Loss)),
            ]
        );
    }

    #[test]
    fn old_result_replay_mid_battle_and_missing_entry_never_emit() {
        let rounds = [
            (Result, Win, 100),
            (Result, Win, 102),
            (Live, Clear, 102),
            (Live, Clear, 103),
            (Result, Loss, 102),
            (Result, Loss, 103),
            (Menu, Classification::Unknown, 100),
            (Live, Clear, 102),
            (Live, Clear, 103),
            (Result, Loss, 102),
            (Result, Loss, 103),
            (Menu, Classification::Unknown, 100),
            (Start, Classification::Unknown, 100),
            (Replay, Win, 102),
            (Live, Clear, 102),
            (Live, Clear, 103),
            (Result, Win, 102),
            (Result, Win, 103),
        ];
        assert!(replay(&rounds).is_empty());
    }

    #[test]
    fn rejects_same_frame_changed_bounds_old_generation_and_missing_sample() {
        let mut detector = AutoDetector::default();
        let mut at = |ms, id, scene, classification, x| {
            detector.observe(ms, id, observation(scene, classification, x))
        };
        assert_eq!(at(0, 0, Menu, Classification::Unknown, 100), None);
        assert_eq!(at(500, 1, Start, Classification::Unknown, 100), None);
        assert_eq!(at(1000, 2, Live, Clear, 100), None);
        assert_eq!(at(1500, 3, Live, Clear, 100), Some(AutoEvent::Started));
        assert_eq!(at(2000, 4, Result, Win, 100), None);
        assert_eq!(at(2500, 4, Result, Win, 100), None);
        assert_eq!(at(2520, 5, Result, Win, 700), None);
        assert_eq!(at(2900, 6, Result, Win, 700), None);
        assert_eq!(at(4500, 7, Result, Win, 700), None);
        assert_eq!(at(5000, 8, Result, Win, 700), None);
        detector.reset();
        assert_eq!(
            detector.observe(5500, 9, observation(Result, Win, 700)),
            None
        );
        assert_eq!(
            detector.observe(6000, 10, observation(Result, Win, 700)),
            None
        );
    }

    #[test]
    fn breaks_result_paired_by_contradictions() {
        let rounds = [
            (Menu, Classification::Unknown, 100),
            (Start, Classification::Unknown, 100),
            (Live, Clear, 100),
            (Live, Clear, 101),
            (Result, Win, 100),
            (Result, Loss, 101),
            (GameScene::Unknown, Classification::Unknown, 100),
            (Result, Loss, 102),
            (Result, Loss, 102),
            (Result, Win, 101),
            (Result, Win, 103),
        ];
        assert_eq!(
            replay(&rounds),
            vec![(3, AutoEvent::Started), (8, AutoEvent::Outcome(Loss))]
        );
    }

    #[derive(Deserialize)]
    struct Fixture {
        expected: String,
        file: String,
        rectangle: Option<ExpectedBounds>,
    }

    #[derive(Deserialize)]
    struct ExpectedBounds {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    }

    #[test]
    #[ignore = "render the supplied HTML with tests/fixtures/game_auto_frames.mjs first"]
    fn full_frame_browser_cases_match_without_input_rectangles() {
        let folder = PathBuf::from(std::env::var("COMPANION_GAME_FRAME_FIXTURES").unwrap());
        let index = std::fs::read(folder.join("index.json")).unwrap();
        let cases: Vec<Fixture> = serde_json::from_slice(&index).unwrap();
        assert!(cases.len() >= 36);
        let mut misses = Vec::new();
        let mut times = Vec::new();
        for case in cases {
            let image = image::open(folder.join(&case.file)).unwrap().to_rgba8();
            let (width, height) = image.dimensions();
            let mut bgra = image.into_raw();
            for pixel in bgra.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
            let at = Instant::now();
            let frame = locate_bgra(width, height, width as usize * 4, &bgra);
            times.push(at.elapsed());
            let actual = match (frame.scene, frame.classification) {
                (Live, Clear) => "live",
                (Result, Win) => "win",
                (Result, Loss) => "loss",
                (Menu, Classification::Unknown) => "menu",
                (Start, Classification::Unknown) => "start",
                _ => "unknown",
            };
            let inside = match (frame.bounds, case.rectangle) {
                (None, None) => true,
                (Some(rect), Some(expected)) => {
                    f64::from(rect.x) >= expected.x - 3.0
                        && f64::from(rect.y) >= expected.y - 3.0
                        && f64::from(rect.x + rect.width) <= expected.x + expected.width + 3.0
                        && f64::from(rect.y + rect.height) <= expected.y + expected.height + 3.0
                }
                _ => false,
            };
            if actual != case.expected || !inside {
                misses.push((case.file, case.expected, actual, frame));
            }
        }
        times.sort_unstable();
        println!(
            "{} full-frame cases. Locator p50 {:?}, p95 {:?}.",
            times.len(),
            times[times.len() / 2],
            times[(times.len() * 95).div_ceil(100) - 1]
        );
        assert_eq!(misses.len(), 0, "{misses:#?}");
    }
}
