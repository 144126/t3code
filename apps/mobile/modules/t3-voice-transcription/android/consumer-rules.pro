# sherpa-onnx reads these classes by name from native code.
-keep class com.k2fsa.sherpa.onnx.** { *; }
# The voice engine finds these by name from native code.
-keep class expo.modules.t3voicetranscription.PhononNative { native <methods>; }
-keep interface expo.modules.t3voicetranscription.PcmSink { *; }
-keepclassmembers class * implements expo.modules.t3voicetranscription.PcmSink { boolean write(byte[]); }
-keep class expo.modules.t3voicetranscription.SmartTurnNative { native <methods>; }
