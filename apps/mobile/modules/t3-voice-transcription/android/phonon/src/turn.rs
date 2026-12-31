//! Smart Turn, which hears whether someone has finished talking or only paused.
//! The input is what Whisper's feature extractor makes of the last 8 seconds.
use ort::session::Session;
use ort::value::Tensor;
use rustfft::{FftPlanner, num_complex::Complex};
use std::f64::consts::PI;

const SAMPLES: usize = 8 * 16_000;
const WINDOW: usize = 400;
const HOP: usize = 160;
const FRAMES: usize = SAMPLES / HOP;
const BINS: usize = WINDOW / 2 + 1;
const MELS: usize = 80;

pub struct Turn {
    session: Session,
    window: Vec<f64>,
    filters: Vec<Vec<f64>>,
}

fn to_mel(hertz: f64) -> f64 {
    if hertz < 1000.0 { hertz * 3.0 / 200.0 } else { 15.0 + (hertz / 1000.0).ln() * 27.0 / 6.4f64.ln() }
}

fn to_hertz(mel: f64) -> f64 {
    if mel < 15.0 { mel * 200.0 / 3.0 } else { 1000.0 * ((mel - 15.0) * 6.4f64.ln() / 27.0).exp() }
}

impl Turn {
    /// `engine` is the ONNX Runtime library, which the app already has for Peel.
    pub fn open(engine: &str, model: &[u8]) -> Result<Self, ort::Error> {
        let environment = ort::init_from(engine).map_err(ort::Error::wrap)?.build()?;
        let session = Session::builder(&environment)?.with_intra_threads(2)?.commit_from_memory(model)?;
        let edges: Vec<f64> =
            (0..MELS + 2).map(|i| to_hertz(to_mel(8000.0) * i as f64 / (MELS + 1) as f64)).collect();
        let filters = edges
            .windows(3)
            .map(|e| {
                (0..BINS)
                    .map(|bin| {
                        let hertz = bin as f64 * 16_000.0 / WINDOW as f64;
                        let slope = ((hertz - e[0]) / (e[1] - e[0])).min((e[2] - hertz) / (e[2] - e[1]));
                        slope.max(0.0) * 2.0 / (e[2] - e[0])
                    })
                    .collect()
            })
            .collect();
        let window =
            (0..WINDOW).map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / WINDOW as f64).cos()).collect();
        Ok(Self { session, window, filters })
    }

    fn features(&self, audio: &[f32]) -> Vec<f32> {
        let audio = &audio[audio.len().saturating_sub(SAMPLES)..];
        let mut samples = vec![0.0; SAMPLES - audio.len()];
        samples.extend(audio.iter().map(|s| *s as f64));
        let mean = samples.iter().sum::<f64>() / SAMPLES as f64;
        let spread = (samples.iter().map(|s| (s - mean).powi(2)).sum::<f64>() / SAMPLES as f64 + 1e-7).sqrt();
        let at = |i: isize| {
            let last = SAMPLES as isize - 1;
            let i = if i < 0 { -i } else if i > last { 2 * last - i } else { i };
            (samples[i as usize] - mean) / spread
        };
        let fft = FftPlanner::new().plan_fft_forward(WINDOW);
        let mut features = vec![0f32; MELS * FRAMES];
        let mut buffer = vec![Complex::new(0.0, 0.0); WINDOW];
        let mut loudest = f64::MIN;
        for frame in 0..FRAMES {
            let start = (frame * HOP) as isize - (WINDOW / 2) as isize;
            for (i, value) in buffer.iter_mut().enumerate() {
                *value = Complex::new(at(start + i as isize) * self.window[i], 0.0);
            }
            fft.process(&mut buffer);
            for (mel, filter) in self.filters.iter().enumerate() {
                let energy: f64 = filter.iter().zip(&buffer).map(|(f, b)| f * b.norm_sqr()).sum();
                let level = energy.max(1e-10).log10();
                loudest = loudest.max(level);
                features[mel * FRAMES + frame] = level as f32;
            }
        }
        for value in &mut features {
            *value = (value.max(loudest as f32 - 8.0) + 4.0) / 4.0;
        }
        features
    }

    /// How likely it is, from 0 to 1, that the person has finished.
    pub fn finished(&mut self, audio: &[f32]) -> Result<f32, ort::Error> {
        let input = Tensor::from_array(([1usize, MELS, FRAMES], self.features(audio)))?;
        let outputs = self.session.run(ort::inputs![input])?;
        Ok(outputs[0].try_extract_tensor::<f32>()?.1[0])
    }
}
