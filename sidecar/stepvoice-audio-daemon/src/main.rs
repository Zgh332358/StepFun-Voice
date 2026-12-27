//! StepVoice Tier 2 Optional Headless Native Audio Sidecar
//!
//! Speaks strict LF ('\n') JSONL over stdin/stdout with `@stepvoice/core`'s `HeadlessSidecarBridge`:
//! - Outbound events (stdout): `ready`, `pcm_in` (24kHz mono s16le base64 + rms), `played`, `flushed`, `error`
//! - Inbound commands (stdin): `pcm_out` (itemId + base64), `flush` (<10ms barge-in silence), `mute`, `shutdown`
//!
//! Completely decoupled from the npm `@stepvoice/plugin` package so default installs require zero native toolchains.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};

const TARGET_SAMPLE_RATE: u32 = 24_000;
const FRAME_SAMPLES: usize = 480; // 20ms @ 24kHz
const MAX_PLAYOUT_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * 10;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum InboundCommand {
    PcmOut {
        #[serde(rename = "itemId")]
        item_id: String,
        #[serde(rename = "audioBase64")]
        audio_base64: String,
    },
    Flush,
    Mute {
        muted: bool,
    },
    Shutdown,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum OutboundEvent<'a> {
    Ready {
        #[serde(rename = "sampleRate")]
        sample_rate: u32,
        aec: bool,
        device: &'a str,
    },
    PcmIn {
        #[serde(rename = "audioBase64")]
        audio_base64: String,
        rms: f32,
    },
    Flushed {
        #[serde(rename = "itemId")]
        item_id: String,
        #[serde(rename = "playedMs")]
        played_ms: u64,
    },
    Error {
        message: String,
    },
}

struct PlayoutState {
    ring: VecDeque<f32>,
    active_item_id: String,
    played_samples: u64,
}

fn emit(writer: &Arc<Mutex<io::Stdout>>, ev: &OutboundEvent<'_>) {
    if let Ok(line) = serde_json::to_string(ev) {
        if let Ok(mut out) = writer.lock() {
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
    }
}

fn main() {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let muted = Arc::new(AtomicBool::new(false));
    let running = Arc::new(AtomicBool::new(true));
    let playout = Arc::new(Mutex::new(PlayoutState {
        ring: VecDeque::with_capacity(TARGET_SAMPLE_RATE as usize * 2),
        active_item_id: String::new(),
        played_samples: 0,
    }));

    let host = cpal::default_host();
    let in_dev = match host.default_input_device() {
        Some(d) => d,
        None => {
            emit(&stdout, &OutboundEvent::Error { message: "No default input microphone found".into() });
            std::process::exit(1);
        }
    };
    let out_dev = match host.default_output_device() {
        Some(d) => d,
        None => {
            emit(&stdout, &OutboundEvent::Error { message: "No default output speaker found".into() });
            std::process::exit(1);
        }
    };

    let in_cfg = in_dev.default_input_config().expect("default input config");
    let out_cfg = out_dev.default_output_config().expect("default output config");
    let in_rate = in_cfg.sample_rate().0 as f64;
    let in_channels = in_cfg.channels() as usize;
    let out_rate = out_cfg.sample_rate().0 as f64;
    let out_channels = out_cfg.channels() as usize;

    // Input capture stream (resamples host rate -> 24kHz mono PCM16 20ms frames)
    let cap_muted = Arc::clone(&muted);
    let cap_stdout = Arc::clone(&stdout);
    let mut cap_buf: Vec<i16> = Vec::with_capacity(FRAME_SAMPLES);
    let mut src_pos: f64 = 0.0;
    let in_ratio = in_rate / (TARGET_SAMPLE_RATE as f64);

    let in_stream = in_dev
        .build_input_stream(
            &in_cfg.into(),
            move |data: &[f32], _| {
                if cap_muted.load(Ordering::Relaxed) {
                    return;
                }
                let frames = data.len() / in_channels.max(1);
                while (src_pos as usize) < frames {
                    let idx = (src_pos as usize) * in_channels.max(1);
                    let sample = data[idx].clamp(-1.0, 1.0);
                    cap_buf.push((sample * 32767.0) as i16);
                    if cap_buf.len() >= FRAME_SAMPLES {
                        let rms = (cap_buf
                            .iter()
                            .map(|&s| {
                                let f = s as f32 / 32768.0;
                                f * f
                            })
                            .sum::<f32>()
                            / cap_buf.len() as f32)
                            .sqrt();
                        let mut bytes = Vec::with_capacity(cap_buf.len() * 2);
                        for s in &cap_buf {
                            bytes.extend_from_slice(&s.to_le_bytes());
                        }
                        emit(
                            &cap_stdout,
                            &OutboundEvent::PcmIn {
                                audio_base64: B64.encode(&bytes),
                                rms,
                            },
                        );
                        cap_buf.clear();
                    }
                    src_pos += in_ratio;
                }
                src_pos -= frames as f64;
            },
            |err| eprintln!("capture error: {err}"),
            None,
        )
        .expect("build input stream");

    // Output playout stream (resamples 24kHz -> host output rate, instant ring flush on barge-in)
    let play_state = Arc::clone(&playout);
    let out_step = (TARGET_SAMPLE_RATE as f64) / out_rate;
    let mut frac_pos: f64 = 0.0;
    let _played_counter = Arc::new(AtomicU64::new(0));

    let out_stream = out_dev
        .build_output_stream(
            &out_cfg.into(),
            move |data: &mut [f32], _| {
                let mut guard = match play_state.lock() {
                    Ok(g) => g,
                    Err(_) => {
                        data.fill(0.0);
                        return;
                    }
                };
                for frame in data.chunks_mut(out_channels.max(1)) {
                    let s = if let Some(&v) = guard.ring.front() {
                        frac_pos += out_step;
                        while frac_pos >= 1.0 {
                            frac_pos -= 1.0;
                            if guard.ring.pop_front().is_some() {
                                guard.played_samples += 1;
                            }
                        }
                        v
                    } else {
                        0.0
                    };
                    for ch in frame.iter_mut() {
                        *ch = s;
                    }
                }
            },
            |err| eprintln!("playout error: {err}"),
            None,
        )
        .expect("build output stream");

    in_stream.play().expect("start capture");
    out_stream.play().expect("start playout");

    let dev_name = in_dev.name().unwrap_or_else(|_| "default".into());
    emit(
        &stdout,
        &OutboundEvent::Ready {
            sample_rate: TARGET_SAMPLE_RATE,
            aec: false, // Enable OS/hardware AEC or link webrtc-audio-processing feature for speakerphone
            device: &dev_name,
        },
    );

    // Control loop on stdin (strict LF JSONL)
    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<InboundCommand>(&line) {
            Ok(InboundCommand::PcmOut { item_id, audio_base64 }) => {
                if let Ok(raw) = B64.decode(audio_base64.as_bytes()) {
                    if let Ok(mut guard) = playout.lock() {
                        if !item_id.is_empty() && guard.active_item_id != item_id {
                            guard.active_item_id = item_id;
                            guard.played_samples = 0;
                        }
                        for pair in raw.chunks_exact(2) {
                            let sample = i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0;
                            if guard.ring.len() >= MAX_PLAYOUT_SAMPLES {
                                guard.ring.pop_front();
                            }
                            guard.ring.push_back(sample);
                        }
                    }
                }
            }
            Ok(InboundCommand::Flush) => {
                if let Ok(mut guard) = playout.lock() {
                    let played_ms = (guard.played_samples * 1000) / (TARGET_SAMPLE_RATE as u64);
                    let item_id = std::mem::take(&mut guard.active_item_id);
                    guard.ring.clear();
                    guard.played_samples = 0;
                    emit(&stdout, &OutboundEvent::Flushed { item_id, played_ms });
                }
            }
            Ok(InboundCommand::Mute { muted: m }) => {
                muted.store(m, Ordering::Relaxed);
            }
            Ok(InboundCommand::Shutdown) => {
                running.store(false, Ordering::Relaxed);
                break;
            }
            Err(err) => {
                emit(&stdout, &OutboundEvent::Error { message: format!("invalid command: {err}") });
            }
        }
    }
}
