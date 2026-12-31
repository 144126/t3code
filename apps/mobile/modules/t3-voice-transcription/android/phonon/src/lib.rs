//! JNI bridge between `PhononSpeech.kt` and the Phonon speech engine, and `SmartTurn.kt` and its model.
mod turn;

use jni::JNIEnv;
use jni::objects::{JByteArray, JClass, JFloatArray, JObject, JString, JValue};
use jni::sys::{jfloat, jlong};
use ptts::checkpoint::{Checkpoint, ResolveOptions};
use ptts::preprocess::Lang;
use ptts::synth::{DeviceKind, Quant, Session, SpeechOptions, Synth};
use std::panic::{AssertUnwindSafe, catch_unwind};

struct Speaker {
    synth: Synth,
    session: Option<(String, Session)>,
}

/// Turns errors and panics into a Java IOException, which cannot cross JNI by themselves.
fn guard<T>(env: &mut JNIEnv, fallback: T, run: impl FnOnce(&mut JNIEnv) -> Result<T, String>) -> T {
    let error = match catch_unwind(AssertUnwindSafe(|| run(env))) {
        Ok(Ok(value)) => return value,
        Ok(Err(error)) => error,
        Err(_) => "The voice engine stopped unexpectedly.".into(),
    };
    if !env.exception_check().unwrap_or(false) {
        let _ = env.throw_new("java/io/IOException", error);
    }
    fallback
}

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

/// Loads the model in `dir`, with every voice in its `voices` folder.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_PhononNative_open(
    mut env: JNIEnv,
    _: JClass,
    dir: JString,
) -> jlong {
    guard(&mut env, 0, |env| {
        let dir: String = env.get_string(&dir).map_err(text)?.into();
        let options = ResolveOptions { quant: Quant::Q80, weights: None };
        let checkpoint = Checkpoint::resolve(&dir, options).map_err(text)?;
        let mut synth =
            checkpoint.builder(Lang::En).device(DeviceKind::Cpu).build().map_err(text)?;
        checkpoint.register_voices(&mut synth);
        Ok(Box::into_raw(Box::new(Speaker { synth, session: None })) as jlong)
    })
}

/// Streams `line` to `sink.write` as 24 kHz 16-bit mono until it is spoken or `write` returns false.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_PhononNative_speak(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    voice: JString,
    line: JString,
    sink: JObject,
) {
    guard(&mut env, (), |env| {
        let speaker = unsafe { &mut *(handle as *mut Speaker) };
        let voice: String = env.get_string(&voice).map_err(text)?.into();
        let line: String = env.get_string(&line).map_err(text)?.into();
        if speaker.session.as_ref().is_none_or(|(name, _)| *name != voice) {
            let options = SpeechOptions::default().voice(voice.clone());
            speaker.session = Some((voice, speaker.synth.session_default(&options).map_err(text)?));
        }
        let Some((_, session)) = &speaker.session else { return Ok(()) };
        // Loading the voice alone keeps the first reply from waiting for it.
        if line.is_empty() {
            return Ok(());
        }
        for samples in session.stream(&line).map_err(text)? {
            let pcm: Vec<u8> = samples
                .map_err(text)?
                .iter()
                .flat_map(|sample| ((sample.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())
                .collect();
            if pcm.is_empty() {
                continue;
            }
            let bytes = env.byte_array_from_slice(&pcm).map_err(text)?;
            let more = env
                .call_method(&sink, "write", "([B)Z", &[JValue::Object(&bytes)])
                .and_then(|value| value.z())
                .map_err(text)?;
            env.delete_local_ref(bytes).map_err(text)?;
            if !more {
                break;
            }
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_PhononNative_close(
    _: JNIEnv,
    _: JClass,
    handle: jlong,
) {
    if handle != 0 {
        drop(unsafe { Box::from_raw(handle as *mut Speaker) });
    }
}

/// Loads Smart Turn from the bytes of its model.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_SmartTurnNative_open(
    mut env: JNIEnv,
    _: JClass,
    model: JByteArray,
) -> jlong {
    guard(&mut env, 0, |env| {
        let model = env.convert_byte_array(&model).map_err(text)?;
        let turn = turn::Turn::open("libonnxruntime.so", &model).map_err(text)?;
        Ok(Box::into_raw(Box::new(turn)) as jlong)
    })
}

/// How likely it is that the person in this 16 kHz audio has finished talking.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_SmartTurnNative_finished(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    audio: JFloatArray,
) -> jfloat {
    guard(&mut env, 0.0, |env| {
        let turn = unsafe { &mut *(handle as *mut turn::Turn) };
        let mut samples = vec![0f32; env.get_array_length(&audio).map_err(text)? as usize];
        env.get_float_array_region(&audio, 0, &mut samples).map_err(text)?;
        turn.finished(&samples).map_err(text)
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_t3voicetranscription_SmartTurnNative_close(
    _: JNIEnv,
    _: JClass,
    handle: jlong,
) {
    if handle != 0 {
        drop(unsafe { Box::from_raw(handle as *mut turn::Turn) });
    }
}
