import { GetSendQuotaCommand, SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { createLogger } from "./logger.js";

const log = createLogger("email");

const ses = new SESClient({
  region: process.env.AWS_REGION || "us-east-2",
  maxAttempts: 2,
  requestHandler: { connectionTimeout: 1500, requestTimeout: 3000, throwOnRequestTimeout: true },
});

/** What SES lets us send: { perSecond, leftToday }. Throws if it can't be asked. */
export async function sendingLimits() {
  const { MaxSendRate, Max24HourSend, SentLast24Hours } = await ses.send(new GetSendQuotaCommand({}));
  const unlimited = Max24HourSend === -1;
  return { perSecond: MaxSendRate, perDay: Max24HourSend, leftToday: unlimited ? Infinity : Max24HourSend - SentLast24Hours };
}

/** Send a plain-text email. Returns true if SES accepted it. */
export async function sendEmail({ to, subject, text }) {
  try {
    await ses.send(
      new SendEmailCommand({
        Source: process.env.SES_FROM_EMAIL,
        Destination: { ToAddresses: [to] },
        Message: { Subject: { Data: subject }, Body: { Text: { Data: text } } },
      })
    );
    return true;
  } catch (err) {
    // SES messages can include the recipient's address, so log only the type.
    log.error("email failed", { error: err.name, status: err.$metadata?.httpStatusCode });
    return false;
  }
}
