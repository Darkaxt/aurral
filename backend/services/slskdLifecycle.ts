// minipc fork: what the music lifecycle needs to know about slskd's answers. The client only
// transports; a reservation is kept, dropped or retried on the marks set here.
import { lifecycleBatch, releaseGoneTransferReservations } from "./lifecycleAdmission.ts";

type TransferClient = { get: (endpoint: string) => Promise<{ status: number; data: unknown }> };
type BatchFiles = Parameters<typeof lifecycleBatch>[1];

// slskd refused every file: no transfer exists.
export const definiteReject = (error: Error) =>
  Object.assign(error, { lifecycleDefiniteReject: true });

// "The server connection must be connected and logged in" is slskd's own login state: nothing
// was dispatched, so the reservation is dropped and the same candidate is retried once slskd
// is logged in again (2026-12-12).
export const notDispatched = (error: Error) =>
  Object.assign(error, { lifecycleNotDispatched: true });

// Tells whether slskd refused before it created a transfer. A 4xx answer is a definite refusal:
// the transfer was never queued. So is slskd's 500 "User X appears to be offline", which it
// throws before creating any transfer record. Holding that as ambiguous kept the reservation
// dispatching forever and filled every lifecycle slot (2026-12-11). The same holds for "Failed
// to connect to user X: Failed to establish a direct or indirect message connection": slskd
// 0.26.2 EnqueueAsync primes the peer connection and rethrows before it opens the database.
export const enqueueRefusal = (status: number, detail: string) =>
  Object.assign(new Error(`slskd enqueue failed: ${detail}`), {
    lifecycleDefiniteReject:
      (status >= 400 && status < 500) ||
      /appears to be offline|Failed to connect to user|Failed to establish a direct or indirect message connection/i.test(
        detail,
      ),
  });

const observeTransfers = (client: TransferClient) => async () => {
  const result = await client.get("/api/v0/transfers/downloads");
  if (result.status !== 200) throw new Error("Cannot observe slskd transfers");
  return result.data;
};

export const admitBatch = <T>(
  client: TransferClient,
  username: string,
  files: BatchFiles,
  submit: () => Promise<T>,
) => lifecycleBatch(username, files, submit, observeTransfers(client));

// Frees lifecycle slots whose slskd transfers are gone.
export const releaseGoneReservations = (client: TransferClient) =>
  releaseGoneTransferReservations(observeTransfers(client));
