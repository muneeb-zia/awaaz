import type { AudioClip } from "../speech/types.js";

/** Everything Awaaz needs from WhatsApp. `from` is the Meta phone_number_id that sends the message. */
export interface Messenger {
  downloadMedia(mediaId: string): Promise<AudioClip>;
  sendText(from: string, to: string, body: string): Promise<string | undefined>;
  sendVoice(from: string, to: string, clip: AudioClip): Promise<string | undefined>;
  sendTemplate(from: string, to: string, template: string, language: string, params: string[]): Promise<string | undefined>;
  markRead(from: string, waMessageId: string): Promise<void>;
}

export class WhatsAppCloudMessenger implements Messenger {
  private readonly base: string;

  constructor(
    private readonly accessToken: string,
    graphVersion: string,
  ) {
    this.base = `https://graph.facebook.com/${graphVersion}`;
  }

  private async graph<T>(path: string, init: RequestInit): Promise<T> {
    const res = await fetch(`${this.base}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.accessToken}`, ...(init.headers ?? {}) },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`WhatsApp API ${path} failed: HTTP ${res.status} ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  async downloadMedia(mediaId: string): Promise<AudioClip> {
    const meta = await this.graph<{ url: string; mime_type: string }>(mediaId, { method: "GET" });
    const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${this.accessToken}` } });
    if (!res.ok) throw new Error(`Media download failed: HTTP ${res.status}`);
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: meta.mime_type };
  }

  private async send(from: string, payload: Record<string, unknown>): Promise<string | undefined> {
    const json = await this.graph<{ messages?: Array<{ id: string }> }>(`${from}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...payload }),
    });
    return json.messages?.[0]?.id;
  }

  sendText(from: string, to: string, body: string) {
    return this.send(from, { to, type: "text", text: { body, preview_url: false } });
  }

  async sendVoice(from: string, to: string, clip: AudioClip) {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", "audio/ogg");
    form.append("file", new Blob([new Uint8Array(clip.data)], { type: "audio/ogg" }), "reply.ogg");
    const media = await this.graph<{ id: string }>(`${from}/media`, { method: "POST", body: form });
    return this.send(from, { to, type: "audio", audio: { id: media.id } });
  }

  sendTemplate(from: string, to: string, template: string, language: string, params: string[]) {
    return this.send(from, {
      to,
      type: "template",
      template: {
        name: template,
        language: { code: language },
        components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }],
      },
    });
  }

  async markRead(from: string, waMessageId: string) {
    await this.send(from, { status: "read", message_id: waMessageId }).catch(() => undefined);
  }
}

/** Records everything instead of calling Meta. Used by tests and the simulator. */
export interface SentMessage {
  from: string;
  to: string;
  kind: "text" | "voice" | "template";
  body: string;
}

export class FakeMessenger implements Messenger {
  public readonly sent: SentMessage[] = [];
  public readonly media = new Map<string, AudioClip>();
  private counter = 0;

  async downloadMedia(mediaId: string): Promise<AudioClip> {
    const clip = this.media.get(mediaId);
    if (!clip) throw new Error(`Unknown media ${mediaId}`);
    return clip;
  }
  private id() {
    return `wamid.out.${++this.counter}`;
  }
  async sendText(from: string, to: string, body: string) {
    this.sent.push({ from, to, kind: "text", body });
    return this.id();
  }
  async sendVoice(from: string, to: string, clip: AudioClip) {
    this.sent.push({ from, to, kind: "voice", body: clip.data.toString("utf8") });
    return this.id();
  }
  async sendTemplate(from: string, to: string, template: string, _language: string, params: string[]) {
    this.sent.push({ from, to, kind: "template", body: `${template}(${params.join(" | ")})` });
    return this.id();
  }
  async markRead() {}

  to(phone: string): SentMessage[] {
    return this.sent.filter((m) => m.to === phone);
  }
  clear() {
    this.sent.length = 0;
  }
}
