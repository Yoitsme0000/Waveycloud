package android.media.audiopolicy;

public class AudioPolicy {
  public android.media.AudioTrack createAudioTrackSource(AudioMix mix) { return null; }

  public static class Builder {
    public Builder(android.content.Context context) {}
    public Builder addMix(AudioMix mix) { return this; }
    public Builder setLooper(android.os.Looper looper) { return this; }
    public AudioPolicy build() { return null; }
  }
}
