package android.media;

public class AudioRecord {
  public static final int RECORDSTATE_RECORDING = 3;

  public static int getMinBufferSize(int rate, int channels, int encoding) { return 0; }
  public void startRecording() {}
  public int getRecordingState() { return 0; }
  public int read(byte[] into, int offset, int size) { return 0; }

  public static class Builder {
    public Builder setAudioSource(int source) { return this; }
    public Builder setAudioFormat(AudioFormat format) { return this; }
    public Builder setBufferSizeInBytes(int size) { return this; }
    public AudioRecord build() { return null; }
  }
}
