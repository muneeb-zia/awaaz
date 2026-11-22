import type { AudioClip, SpeechToText, TextToSpeech, Transcription } from "./types.js";

/**
 * Test double: the "audio" bytes are simply the UTF-8 transcript.
 * Lets tests and the simulator drive the whole pipeline with typed sentences.
 */
export class FakeSpeechToText implements SpeechToText {
  async transcribe(clip: AudioClip): Promise<Transcription> {
    return { text: clip.data.toString("utf8").trim() };
  }
}

export class FakeTextToSpeech implements TextToSpeech {
  public readonly spoken: { text: string; language: string }[] = [];
  async synthesize(text: string, language: string): Promise<AudioClip> {
    this.spoken.push({ text, language });
    return { data: Buffer.from(`[voice:${language}] ${text}`, "utf8"), mimeType: "audio/ogg; codecs=opus" };
  }
}

export function fakeVoiceNote(transcript: string): AudioClip {
  return { data: Buffer.from(transcript, "utf8"), mimeType: "audio/ogg; codecs=opus" };
}
