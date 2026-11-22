export interface AudioClip {
  data: Buffer;
  /** e.g. "audio/ogg; codecs=opus" (WhatsApp voice notes) */
  mimeType: string;
}

export interface Transcription {
  text: string;
  /** Language reported by the speech engine, if any (ISO code or name). */
  language?: string;
}

export interface SpeechToText {
  transcribe(clip: AudioClip): Promise<Transcription>;
}

export interface TextToSpeech {
  /** Returns an OGG/Opus clip suitable for a WhatsApp voice note. */
  synthesize(text: string, language: string): Promise<AudioClip>;
}
