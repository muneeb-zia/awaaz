import { Queue, Worker } from "bullmq";

/** Handler receives the stored message id and whether this is the last retry. */
export type JobHandler = (messageId: string, isFinalAttempt: boolean) => Promise<void>;

export interface JobQueue {
  enqueue(messageId: string): Promise<void>;
  /** Resolves when all queued work has finished (used by tests and graceful shutdown). */
  drain(): Promise<void>;
  close(): Promise<void>;
}

const ATTEMPTS = 3;

/** In-process queue for development and tests: same retry semantics, no Redis. */
export class InlineQueue implements JobQueue {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly handler: JobHandler,
    private readonly backoffMs = 1000,
  ) {}

  async enqueue(messageId: string): Promise<void> {
    const run = (async () => {
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        try {
          await this.handler(messageId, attempt === ATTEMPTS);
          return;
        } catch {
          if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, this.backoffMs * 2 ** (attempt - 1)));
        }
      }
    })();
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  async close(): Promise<void> {
    await this.drain();
  }
}

/** Production queue on Redis (BullMQ): survives restarts, retries with exponential backoff. */
export class BullJobQueue implements JobQueue {
  private readonly queue: Queue;
  private readonly worker: Worker;

  constructor(redisUrl: string, handler: JobHandler, concurrency = 8) {
    const connection = { url: redisUrl, maxRetriesPerRequest: null };
    this.queue = new Queue("inbound-messages", {
      connection,
      defaultJobOptions: {
        attempts: ATTEMPTS,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    });
    this.worker = new Worker(
      "inbound-messages",
      async (job) => handler(job.data.messageId as string, job.attemptsMade + 1 >= ATTEMPTS),
      { connection, concurrency },
    );
  }

  async enqueue(messageId: string): Promise<void> {
    // jobId = messageId: enqueuing the same message twice is a no-op.
    await this.queue.add("process", { messageId }, { jobId: messageId });
  }

  async drain(): Promise<void> {}

  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }
}
