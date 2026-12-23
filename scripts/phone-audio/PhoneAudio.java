import android.app.ActivityThread;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiopolicy.AudioMix;
import android.media.audiopolicy.AudioMixingRule;
import android.media.audiopolicy.AudioPolicy;
import android.os.Looper;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

// Runs inside the phone as root (app_process), started by scripts/audio.js.
//
//   stdout  the phone's sound: 48 kHz stereo s16le
//   stdin   the visitor's microphone: 24 kHz mono s16le, only while it is on
//   stderr  log lines ("sound ready", "mic ready")
//
// Sound is recorded from REMOTE_SUBMIX, the output redroid plays into.
// The microphone is an audio policy mix: Android gives every app that records
// from a microphone source what is written to this mix's track instead. The
// device exists only while the track plays, so silence is written when the
// visitor's microphone is off.
//
// Build: scripts/phone-audio/build.sh (makes scripts/phone-audio.jar).
public final class PhoneAudio {
  private static final int RATE = 48000;
  private static final int MIC_RATE = 24000;
  private static final int CHUNK = RATE / 50;
  private static final int MIC_CHUNK = MIC_RATE / 50;

  public static void main(String[] args) {
    final OutputStream out = new FileOutputStream(FileDescriptor.out);
    System.setOut(System.err);
    try {
      Looper.prepareMainLooper();
      final Context context = ActivityThread.systemMain().getSystemContext();
      final MicQueue queue = new MicQueue();
      start("stdin", () -> readMic(new FileInputStream(FileDescriptor.in), queue));
      start("sound", () -> captureSound(out, () -> start("mic", () -> {
        try {
          playMic(context, queue);
        } catch (Throwable error) {
          log("mic off: " + error);
        }
      })));
      Looper.loop();
    } catch (Throwable error) {
      quit("start failed: " + error);
    }
  }

  private interface Work {
    void run() throws Exception;
  }

  private static void start(String name, Work work) {
    Thread thread = new Thread(() -> {
      try {
        work.run();
      } catch (Throwable error) {
        quit(name + " stopped: " + error);
      }
    }, name);
    thread.setPriority(Thread.MAX_PRIORITY);
    thread.start();
  }

  private static void log(String text) {
    System.err.println(text);
    System.err.flush();
  }

  private static void quit(String why) {
    log(why);
    Runtime.getRuntime().halt(1);
  }

  private static void captureSound(OutputStream out, Work onReady) throws Exception {
    AudioFormat format = new AudioFormat.Builder()
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(RATE)
        .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
        .build();
    int least = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
    AudioRecord record = new AudioRecord.Builder()
        .setAudioSource(MediaRecorder.AudioSource.REMOTE_SUBMIX)
        .setAudioFormat(format)
        .setBufferSizeInBytes(Math.max(least, CHUNK * 4) * 4)
        .build();
    record.startRecording();
    if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("Android refused the recording");
    byte[] chunk = new byte[CHUNK * 4];
    boolean ready = false;
    while (true) {
      int got = record.read(chunk, 0, chunk.length);
      if (got <= 0) throw new IllegalStateException("read " + got);
      out.write(chunk, 0, got);
      if (!ready) {
        ready = true;
        log("sound ready");
        onReady.run();
      }
    }
  }

  private static void playMic(Context context, MicQueue queue) {
    AudioMixingRule.Builder rule = new AudioMixingRule.Builder();
    int[] sources = {
        MediaRecorder.AudioSource.DEFAULT,
        MediaRecorder.AudioSource.MIC,
        MediaRecorder.AudioSource.CAMCORDER,
        MediaRecorder.AudioSource.VOICE_RECOGNITION,
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        MediaRecorder.AudioSource.UNPROCESSED,
        MediaRecorder.AudioSource.VOICE_PERFORMANCE,
    };
    for (int source : sources) {
      rule.addRule(new AudioAttributes.Builder().setCapturePreset(source).build(), AudioMixingRule.RULE_MATCH_ATTRIBUTE_CAPTURE_PRESET);
    }
    AudioMix mix = new AudioMix.Builder(rule.build())
        .setFormat(new AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
            .build())
        .setRouteFlags(AudioMix.ROUTE_FLAG_LOOP_BACK)
        .build();
    AudioPolicy policy = new AudioPolicy.Builder(context).addMix(mix).setLooper(Looper.getMainLooper()).build();
    int status = new AudioManager(context).registerAudioPolicy(policy);
    if (status != AudioManager.SUCCESS) throw new IllegalStateException("audio policy refused (" + status + ")");
    AudioTrack track = policy.createAudioTrackSource(mix);
    if (track == null) throw new IllegalStateException("no microphone track");
    track.play();
    log("mic ready");

    short[] in = new short[MIC_CHUNK];
    short[] stereo = new short[CHUNK * 2];
    short last = 0;
    while (true) {
      queue.take(in);
      int at = 0;
      for (short next : in) {
        short middle = (short) ((last + next) / 2);
        stereo[at++] = middle;
        stereo[at++] = middle;
        stereo[at++] = next;
        stereo[at++] = next;
        last = next;
      }
      int wrote = track.write(stereo, 0, stereo.length);
      if (wrote < 0) throw new IllegalStateException("write " + wrote);
    }
  }

  private static void readMic(InputStream in, MicQueue queue) throws Exception {
    byte[] bytes = new byte[4096];
    int held = 0;
    while (true) {
      int got = in.read(bytes, held, bytes.length - held);
      if (got < 0) quit("stdin closed");
      int have = held + got;
      queue.put(bytes, have / 2);
      held = have % 2;
      if (held == 1) bytes[0] = bytes[have - 1];
    }
  }

  // Evens out network jitter: starts after 60 ms is waiting, plays silence when
  // it runs dry, and skips ahead when more than 240 ms has piled up.
  private static final class MicQueue {
    private static final int SIZE = MIC_RATE;
    private static final int START = MIC_RATE * 60 / 1000;
    private static final int MOST = MIC_RATE * 240 / 1000;
    private final short[] ring = new short[SIZE];
    private int from = 0;
    private int count = 0;
    private boolean playing = false;

    synchronized void put(byte[] bytes, int samples) {
      for (int i = 0; i < samples; i++) {
        ring[(from + count) % SIZE] = (short) ((bytes[i * 2] & 0xff) | (bytes[i * 2 + 1] << 8));
        if (count < SIZE) count++;
        else from = (from + 1) % SIZE;
      }
      if (count > MOST) {
        int skip = count - START;
        from = (from + skip) % SIZE;
        count -= skip;
      }
    }

    synchronized void take(short[] into) {
      if (!playing && count >= START) playing = true;
      if (playing && count < into.length) playing = false;
      for (int i = 0; i < into.length; i++) {
        if (playing) {
          into[i] = ring[from];
          from = (from + 1) % SIZE;
          count--;
        } else {
          into[i] = 0;
        }
      }
    }
  }
}
