import { randomInt } from "crypto";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TABLE } from "./table.js";
import { createLogger } from "./logger.js";

const log = createLogger("deletion-log");

/**
 * A record of each request to delete an account, which Ring's content policy
 * (4.1.3) asks for. `npm run deletions` lists them.
 *
 * It says when and how someone asked, when it was finished, and a reference the
 * customer or Ring can give us. It never says who asked: a name, email, or Ring
 * account ID here would be data we failed to delete.
 *
 * Kept for 2 years, as California's privacy rules ask for such records.
 * routes/policies.js tells customers, so change both.
 */
const KEPT_MS = 2 * 365 * 24 * 60 * 60 * 1000;

const LETTERS = "BCDFGHJKLMNPQRSTVWXZ23456789"; // no vowels or lookalikes, so it's easy to read out

export function newReference() {
  const part = () => Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  return `${part()}-${part()}`;
}

/**
 * Run `work`, which deletes the data, with a record from before it starts. If it
 * fails, the record stays unfinished. Running it again with the same reference
 * finishes that record and keeps the dates it already has.
 *
 * Finished also covers a request with nothing left to delete, and a removal in
 * the Ring app by a customer who has added DoorCheck again since.
 * `via` is "app" or "ring". A record that can't be saved never stops a deletion.
 */
export async function recordDeletion({ reference, via, requestedAt }, work) {
  const save = async (dates) => {
    const fields = {
      via,
      requestedAt: new Date(requestedAt).toISOString(),
      ttl: Math.floor((requestedAt + KEPT_MS) / 1000),
      ...dates,
    };
    const names = Object.keys(fields);
    try {
      await docClient.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { PK: `DELETION#${reference}`, SK: "RECORD" },
          UpdateExpression: `SET ${names.map((n) => `#${n} = if_not_exists(#${n}, :${n})`).join(", ")}`,
          ExpressionAttributeNames: Object.fromEntries(names.map((n) => [`#${n}`, n])),
          ExpressionAttributeValues: Object.fromEntries(names.map((n) => [`:${n}`, fields[n]])),
        })
      );
    } catch (err) {
      log.error("could not save a deletion record", { reference, error: err.name });
    }
  };
  await save();
  const result = await work();
  await save({ finishedAt: new Date().toISOString() });
  return result;
}
