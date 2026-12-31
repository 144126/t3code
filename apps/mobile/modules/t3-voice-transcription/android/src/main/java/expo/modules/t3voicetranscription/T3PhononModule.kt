package expo.modules.t3voicetranscription

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible

class T3PhononModule : Module() {
  private val speech get() = PhononSpeech.get(requireNotNull(appContext.reactContext))

  override fun definition() = ModuleDefinition {
    Name("T3Phonon")

    Constant("available") { PhononNative.available }

    Function("prepare") { voice: String -> speech.prepare(voice) }

    AsyncFunction("start") { id: String, lines: List<String>, voice: String ->
      speech.start(id, lines, voice)
      "content://${requireNotNull(appContext.reactContext).packageName}.phonon/$id"
    }

    AsyncFunction("progress") Coroutine { id: String, lines: Int, levels: Int ->
      val progress = runInterruptible(Dispatchers.IO) { speech.reading(id)?.progress(lines, levels) }
      mapOf(
        "ends" to progress?.ends.orEmpty(),
        "levels" to progress?.levels.orEmpty(),
        "done" to (progress?.done ?: true)
      )
    }

    Function("stop") { id: String -> speech.stop(id) }
  }
}
