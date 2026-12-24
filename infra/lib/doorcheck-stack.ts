// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import * as path from "path";
import { Construct } from "constructs";
import {
  ArnFormat,
  Stack,
  StackProps,
  Duration,
  RemovalPolicy,
  CfnOutput,
} from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sns from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";

export interface DoorCheckStackProps extends StackProps {
  /** Deployment stage, for example "staging" or "prod". Prefixes every resource name. */
  stage: string;
  ringClientId: string;
  /** Verified SES "From" address used to send passwordless sign-in codes. */
  sesFromEmail: string;
  /** Contact address on the public privacy, terms, and support pages. Alarms go here too. */
  supportEmail: string;
  /** DoorCheck's page in the Ring Appstore, or "" until Ring approves it. */
  listingUrl: string;
}

/**
 * Serverless stack for one DoorCheck stage:
 *   - 1 DynamoDB table (single-table design + StatusIndex GSI + TTL)
 *   - 1 Lambda (the Express backend, bundled with esbuild; frontend dist copied in)
 *   - 1 HTTP API Gateway proxying everything to the Lambda
 *   - 1 SQS FIFO queue for Ring events, with a dead-letter queue
 *   - 1 worker Lambda that handles those events
 *   - 1 Step Functions state machine and timer Lambda for visits
 *   - 1 Lambda that renews every Ring link once a day
 *   - 1 private S3 bucket and a Lambda for visit photos
 *   - 1 CloudWatch log group per Lambda (30-day retention)
 *   - 6 alarms that email the support address
 *
 * The rest of the visit pipeline (Alexa) gets added
 * here as the backlog lands. See docs/ARCHITECTURE.md.
 */
export class DoorCheckStack extends Stack {
  constructor(scope: Construct, id: string, props: DoorCheckStackProps) {
    super(scope, id, props);

    const { stage } = props;
    const name = `doorcheck-${stage}`;
    // Prod keeps its table and logs if the stack is ever deleted; other
    // stages clean up after themselves. A first deploy that fails cleans up
    // too, or the names it left behind would block the next try.
    const removalPolicy = stage === "prod" ? RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE : RemovalPolicy.DESTROY;

    // Only prod needs a plan (backend/src/plan.js). Ring gives test accounts none.
    const planRequired = stage === "prod" ? "yes" : "no";

    const backendDir = path.resolve(__dirname, "../../backend");
    const frontendDist = path.resolve(__dirname, "../../frontend/dist");

    // ── DynamoDB single table ────────────────────────────────────────────────
    const table = new dynamodb.Table(this, "Table", {
      tableName: name,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "ttl",
      removalPolicy,
    });

    // GSI used to list UNCLAIMED tokens during account linking.
    table.addGlobalSecondaryIndex({
      indexName: "StatusIndex",
      partitionKey: { name: "status", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ── Logs ─────────────────────────────────────────────────────────────────
    // Owned by the stack, so logs expire after 30 days and `npm run destroy`
    // deletes them. (Without this, Lambda creates its own log group that
    // keeps logs forever and survives teardown.) Keep retention
    // short and match it in the privacy policy.
    // The name deliberately isn't Lambda's default (/aws/lambda/<function>):
    // that group may already exist from an earlier deploy, and a running
    // Lambda can recreate it at any moment, which would make this deploy fail.
    const logGroup = new logs.LogGroup(this, "ApiLogs", {
      logGroupName: `/doorcheck/${stage}/api`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy,
    });

    // Secrets live here, one encrypted parameter each (`npm run secrets`). The
    // stack only knows the path, so values never reach the template.
    const secretsPath = `/doorcheck/${stage}`;

    // Some dependencies (e.g. @codegenie/serverless-express) are CommonJS and
    // use `require()` internally. esbuild's CJS→ESM output drops the real
    // `require`, so we recreate it from `module` via a banner. Without this
    // the Lambda throws `Dynamic require of "util" is not supported` at init.
    // Keep single quotes inside it: on Windows the shell strips double quotes.
    const banner =
      "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);";

    const readSecrets = new iam.PolicyStatement({
      actions: ["ssm:GetParametersByPath"],
      resources: [
        this.formatArn({ service: "ssm", resource: "parameter", resourceName: secretsPath.slice(1) }),
        this.formatArn({ service: "ssm", resource: "parameter", resourceName: `${secretsPath.slice(1)}/*` }),
      ],
    });

    // ── Ring event queue ─────────────────────────────────────────────────────
    // Events that keep failing land in the dead-letter queue. Both keep
    // messages briefly because they contain Ring account and device IDs.
    const deadLetters = new sqs.Queue(this, "EventDeadLetters", {
      queueName: `${name}-events-dlq.fifo`,
      fifo: true,
      retentionPeriod: Duration.days(4),
      enforceSSL: true,
      removalPolicy,
    });
    const events = new sqs.Queue(this, "Events", {
      queueName: `${name}-events.fifo`,
      fifo: true,
      retentionPeriod: Duration.days(1),
      // Has to be above the worker's timeout. Events that fail don't wait this
      // long: the worker asks for them back after 30 seconds (retrySoon).
      visibilityTimeout: Duration.seconds(100),
      deadLetterQueue: { queue: deadLetters, maxReceiveCount: 4 },
      enforceSSL: true,
      removalPolicy,
    });

    // ── Visit photos ─────────────────────────────────────────────────────────
    // Private, encrypted, and unversioned, so a deleted photo is really gone.
    // To delete a stage's stack, empty its bucket first.
    const photos = new s3.Bucket(this, "Photos", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      removalPolicy,
      lifecycleRules: [
        { expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { expiration: Duration.days(7), tagFilters: { keep: "7days" } },
      ],
    });

    // ── Lambda (Express backend) ─────────────────────────────────────────────
    const fn = new NodejsFunction(this, "ApiFunction", {
      functionName: `${name}-api`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup,
      entry: path.join(backendDir, "lambda.js"),
      handler: "handler",
      memorySize: 512,
      timeout: Duration.seconds(29), // HTTP API max integration timeout
      environment: {
        DOORCHECK_STAGE: stage,
        DYNAMODB_TABLE: table.tableName,
        RING_CLIENT_ID: props.ringClientId,
        SECRETS_PATH: secretsPath,
        EVENT_QUEUE_URL: events.queueUrl,
        PHOTO_BUCKET: photos.bucketName,
        // Verified SES sender for passwordless sign-in code emails.
        SES_FROM_EMAIL: props.sesFromEmail,
        SUPPORT_EMAIL: props.supportEmail,
        RING_LISTING_URL: props.listingUrl,
        // The Lambda serves the SPA itself, so the frontend origin is "" (same origin).
        FRONTEND_URL: "",
      },
      bundling: {
        format: OutputFormat.ESM,
        target: "node22",
        banner,
        // Copy the built frontend into ./public next to the handler so the
        // Express static middleware can serve it from the same Lambda. The copy
        // runs through Node (fs.cpSync) rather than shell `cp`/`mkdir` so it
        // works identically on Windows, macOS, and Linux.
        commandHooks: {
          beforeBundling: () => [],
          beforeInstall: () => [],
          afterBundling: (_inputDir: string, outputDir: string) => {
            const src = JSON.stringify(frontendDist);
            const dest = JSON.stringify(path.join(outputDir, "public"));
            // Single-line Node script: copy frontend/dist → <out>/public if it
            // exists, otherwise warn (same behavior as the old `|| echo`).
            const script =
              `const fs=require('fs');` +
              `const s=${src},d=${dest};` +
              `if(fs.existsSync(s)){fs.mkdirSync(d,{recursive:true});fs.cpSync(s,d,{recursive:true});}` +
              `else{console.log('frontend/dist not found - run npm run build first');}`;
            return [`node -e "${script.replace(/"/g, '\\"')}"`];
          },
        },
      },
    });

    // Only what the code uses. Deleting an account may have to look through the
    // whole table for the customer, so the two functions that do it can scan.
    const readAndWrite = ["Query", "GetItem", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"].map(
      (action) => `dynamodb:${action}`
    );
    table.grant(fn, ...readAndWrite, "dynamodb:Scan");
    photos.grantRead(fn); // links to photos on the visit page
    photos.grantDelete(fn); // customers deleting their data
    // Switching between 7 and 30 days changes the tag the bucket's cleanup goes by.
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["s3:PutObjectTagging"], resources: [photos.arnForObjects("*")] })
    );

    // Read this stage's secrets. Decryption goes through the AWS managed SSM
    // key, which needs no extra permission.
    fn.addToRolePolicy(readSecrets);
    events.grantSendMessages(fn);

    // Sign-in codes and family alerts go out through SES. The SES_FROM_EMAIL
    // identity must be verified in SES (and, while the account is in the SES
    // sandbox, recipient addresses must be verified too).
    const sendEmail = new iam.PolicyStatement({
      actions: ["ses:SendEmail", "ses:SendRawEmail"],
      resources: ["*"],
      conditions: { StringEquals: { "ses:FromAddress": props.sesFromEmail } },
    });
    fn.addToRolePolicy(sendEmail);

    // ── Lambda (Ring event worker) ───────────────────────────────────────────
    const worker = new NodejsFunction(this, "WorkerFunction", {
      functionName: `${name}-worker`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "WorkerLogs", {
        logGroupName: `/doorcheck/${stage}/worker`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
      entry: path.join(backendDir, "worker.js"),
      handler: "handler",
      memorySize: 512,
      // Alerts go out in the first seconds. The rest is for renewing a Ring token,
      // which can take 60: cutting that off would break the customer's link.
      timeout: Duration.seconds(90),
      environment: {
        DYNAMODB_TABLE: table.tableName,
        EVENT_QUEUE_URL: events.queueUrl,
        RING_CLIENT_ID: props.ringClientId,
        SECRETS_PATH: secretsPath,
        SES_FROM_EMAIL: props.sesFromEmail,
        PHOTO_BUCKET: photos.bucketName,
      },
      bundling: { format: OutputFormat.ESM, target: "node22", banner },
    });
    table.grant(worker, ...readAndWrite, "dynamodb:Scan");
    // It deletes everything when a customer removes DoorCheck in the Ring app.
    photos.grantDelete(worker);
    worker.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [photos.bucketArn] }));
    worker.addToRolePolicy(readSecrets);
    worker.addToRolePolicy(sendEmail);
    // One event at a time per worker, so a slow one never holds up another
    // doorbell's. The limit keeps a burst from flooding Ring or the API.
    worker.addEventSource(new SqsEventSource(events, { batchSize: 1, maxConcurrency: 20 }));

    // ── Lambda (visit photos) ────────────────────────────────────────────────
    const snapshot = new NodejsFunction(this, "SnapshotFunction", {
      functionName: `${name}-snapshot`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "SnapshotLogs", {
        logGroupName: `/doorcheck/${stage}/snapshot`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
      entry: path.join(backendDir, "snapshot.js"),
      handler: "handler",
      memorySize: 256,
      timeout: Duration.seconds(75), // 30 seconds of tries, plus the last downloads (RUN_LIMIT_MS)
      retryAttempts: 1,
      maxEventAge: Duration.minutes(2),
      environment: {
        DYNAMODB_TABLE: table.tableName,
        RING_CLIENT_ID: props.ringClientId,
        SECRETS_PATH: secretsPath,
        PHOTO_BUCKET: photos.bucketName,
      },
      bundling: { format: OutputFormat.ESM, target: "node22", banner },
    });
    table.grant(snapshot, ...readAndWrite);
    photos.grantPut(snapshot);
    photos.grantDelete(snapshot);
    snapshot.addToRolePolicy(readSecrets);
    snapshot.grantInvoke(worker);
    worker.addEnvironment("SNAPSHOT_FUNCTION", snapshot.functionName);

    // ── Visit timer ──────────────────────────────────────────────────────────
    // One run per visit: wait, take the step that's due, repeat until the visit
    // closes. The steps themselves are in backend/src/visitFlow.js. A doorbell that
    // goes offline gets a run with one step (backend/src/doorbells.js).
    const timer = new NodejsFunction(this, "TimerFunction", {
      functionName: `${name}-timer`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "TimerLogs", {
        logGroupName: `/doorcheck/${stage}/timer`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
      entry: path.join(backendDir, "timer.js"),
      handler: "handler",
      memorySize: 512,
      timeout: Duration.seconds(20),
      environment: {
        DYNAMODB_TABLE: table.tableName,
        SECRETS_PATH: secretsPath,
        SES_FROM_EMAIL: props.sesFromEmail,
      },
      bundling: { format: OutputFormat.ESM, target: "node22", banner },
    });
    table.grant(timer, ...readAndWrite);
    events.grantSendMessages(timer); // asks the worker to check on an offline doorbell
    timer.addEnvironment("EVENT_QUEUE_URL", events.queueUrl);
    timer.addToRolePolicy(readSecrets);
    timer.addToRolePolicy(sendEmail);

    const wait = new sfn.Wait(this, "WaitForNextStep", {
      time: sfn.WaitTime.timestampPath("$.nextAt"),
    });
    const step = new LambdaInvoke(this, "TakeStep", {
      lambdaFunction: timer,
      payloadResponseOnly: true,
      retryOnServiceExceptions: false, // the retry below covers every error
    });
    // Keep trying for as long as a visit can last: a run that gives up can't be
    // started again. The timeout below ends it either way.
    step.addRetry({
      interval: Duration.seconds(2),
      backoffRate: 2,
      maxDelay: Duration.seconds(20),
      maxAttempts: 200,
    });
    const visitTimer = new sfn.StateMachine(this, "VisitTimer", {
      stateMachineName: `${name}-visits`,
      definitionBody: sfn.DefinitionBody.fromChainable(
        wait.next(step).next(
          new sfn.Choice(this, "VisitClosed")
            .when(sfn.Condition.booleanEquals("$.done", true), new sfn.Succeed(this, "Closed"))
            .otherwise(wait)
        )
      ),
      timeout: Duration.hours(1),
      removalPolicy,
    });
    visitTimer.grantStartExecution(worker);
    worker.addEnvironment("VISIT_TIMER_ARN", visitTimer.stateMachineArn);
    // The API starts one when an answer didn't reach everyone. The timer needs the
    // API's address, so using the ARN itself here would be a circular reference.
    const visitTimerArn = this.formatArn({
      service: "states",
      resource: "stateMachine",
      resourceName: `${name}-visits`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["states:StartExecution"], resources: [visitTimerArn] }));
    fn.addEnvironment("VISIT_TIMER_ARN", visitTimerArn);

    // ── Daily Ring link renewal ──────────────────────────────────────────────
    const renewal = new NodejsFunction(this, "RenewalFunction", {
      functionName: `${name}-renewal`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "RenewalLogs", {
        logGroupName: `/doorcheck/${stage}/renewal`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
      entry: path.join(backendDir, "renewal.js"),
      handler: "handler",
      memorySize: 256,
      timeout: Duration.minutes(10),
      retryAttempts: 2, // a run that leaves links behind fails, and runs again
      environment: {
        DYNAMODB_TABLE: table.tableName,
        RING_CLIENT_ID: props.ringClientId,
        SECRETS_PATH: secretsPath,
        SES_FROM_EMAIL: props.sesFromEmail,
      },
      bundling: { format: OutputFormat.ESM, target: "node22", banner },
    });
    // It reads and replaces tokens, takes the refresh lock, and tells owners once
    // when their link is lost.
    table.grant(
      renewal,
      "dynamodb:Query",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:DeleteItem",
      "dynamodb:ConditionCheckItem"
    );
    renewal.addToRolePolicy(readSecrets);
    renewal.addToRolePolicy(sendEmail);
    new Rule(this, "DailyRenewal", {
      schedule: Schedule.cron({ minute: "20", hour: "9" }), // UTC, early morning in the US
      targets: [new LambdaFunction(renewal)],
    });

    // ── Weekly summary email ─────────────────────────────────────────────────
    const weekly = new NodejsFunction(this, "WeeklyFunction", {
      functionName: `${name}-weekly`,
      runtime: lambda.Runtime.NODEJS_22_X,
      logGroup: new logs.LogGroup(this, "WeeklyLogs", {
        logGroupName: `/doorcheck/${stage}/weekly`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
      entry: path.join(backendDir, "weekly.js"),
      handler: "handler",
      memorySize: 256,
      timeout: Duration.minutes(10),
      environment: {
        DYNAMODB_TABLE: table.tableName,
        RING_CLIENT_ID: props.ringClientId,
        SECRETS_PATH: secretsPath,
        SES_FROM_EMAIL: props.sesFromEmail,
      },
      bundling: { format: OutputFormat.ESM, target: "node22", banner },
    });
    table.grant(weekly, ...readAndWrite);
    weekly.addToRolePolicy(readSecrets);
    weekly.addToRolePolicy(sendEmail);
    weekly.addToRolePolicy(new iam.PolicyStatement({ actions: ["ses:GetSendQuota"], resources: ["*"] }));
    // It sends to homes where it's Sunday from 6:30 PM to midnight. That's Sunday or Monday in UTC.
    new Rule(this, "WeeklySummary", {
      schedule: Schedule.cron({ minute: "30", hour: "*", weekDay: "SUN,MON" }),
      targets: [new LambdaFunction(weekly)],
    });

    // ── Alarms ───────────────────────────────────────────────────────────────
    // Problems no customer would tell us about. The address has to confirm once.
    const alarmTopic = new sns.Topic(this, "Alarms", { displayName: `DoorCheck ${stage}` });
    alarmTopic.addSubscription(new EmailSubscription(props.supportEmail));

    // The renewal tries each link once per run. A link that worked in the last
    // few days is newly lost; older ones are rejected again every day.
    const lostLinks = renewal.logGroup
      .addMetricFilter("LostRingLinks", {
        filterPattern: logs.FilterPattern.literal('{ $.msg = "link rejected" && $.daysSinceRenewed <= 1 }'),
        metricNamespace: name,
        metricName: "LostRingLinks",
      })
      .metric({ statistic: "Sum", period: Duration.hours(1) });
    // The worker and the visit timer both send alerts.
    const badAlerts = new cloudwatch.MathExpression({
      expression: "FILL(worker, 0) + FILL(timer, 0)",
      usingMetrics: Object.fromEntries(
        Object.entries({ worker, timer }).map(([sender, { logGroup }]) => [
          sender,
          logGroup
            .addMetricFilter("BadAlerts", {
              filterPattern: logs.FilterPattern.literal(
                '{ $.webhook_to_family_alert_ms > 10000 || $.msg = "message not sent" }'
              ),
              metricNamespace: name,
              metricName: `BadAlerts-${sender}`,
            })
            .metric({ statistic: "Sum" }),
        ])
      ),
      period: Duration.hours(1),
      label: "Alerts late or not sent",
    });
    // Dead events stay queued for days, so watch for new ones, not how many there are.
    const newDeadEvents = new cloudwatch.MathExpression({
      expression: "DIFF(FILL(waiting, 0))",
      usingMetrics: { waiting: deadLetters.metricApproximateNumberOfMessagesVisible({ statistic: "Maximum" }) },
      period: Duration.minutes(5),
      label: "New events given up on",
    });

    // Events we didn't accept: our own errors, signatures that don't match, and
    // crashes or timeouts, which never reach our logs as either.
    const refusedEvents = new cloudwatch.MathExpression({
      expression: "FILL(refused, 0) + FILL(crashed, 0)",
      usingMetrics: {
        refused: fn.logGroup
          .addMetricFilter("RefusedEvents", {
            filterPattern: logs.FilterPattern.literal(
              '{ $.msg = "webhook processing error" || ($.msg = "webhook signature verification failed" && $.signed IS TRUE) }'
            ),
            metricNamespace: name,
            metricName: "RefusedEvents",
          })
          .metric({ statistic: "Sum" }),
        crashed: fn.metricErrors(),
      },
      period: Duration.hours(1),
      label: "Ring events refused",
    });
    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, alarmDescription: string) =>
      new cloudwatch.Alarm(this, id, {
        alarmName: `${name}-${id}`,
        alarmDescription,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new SnsAction(alarmTopic));
    alarm(
      "RenewalFailed",
      renewal.metricErrors({ period: Duration.hours(1) }),
      3, // the first run and both retries
      "The daily renewal left some Ring links behind. Links that aren't renewed for 30 days stop working."
    );
    // One is normal: Ring rejects the link of someone who removed DoorCheck.
    // Retries can count the same link three times.
    alarm("RingLinksLost", lostLinks, 7, "Ring rejected at least 3 links that worked a day ago.");
    alarm("AlertsLateOrFailed", badAlerts, 3, "At least 3 alerts in an hour took over 10 seconds or failed to send.");
    alarm(
      "EventsGivenUp",
      newDeadEvents,
      1,
      "A Ring event failed every try, so a ring may have gone without an alert."
    );

    alarm(
      "EventsRefused",
      refusedEvents,
      3,
      "The API crashed or turned away Ring events at least 3 times in an hour. If the log says the signature failed, check the signing key."
    );

    // ── HTTP API Gateway (catch-all → Lambda) ────────────────────────────────
    const integration = new HttpLambdaIntegration("ApiIntegration", fn);
    const api = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: name,
      defaultIntegration: integration,
    });

    // Far more than families need. Without a limit, a flood of requests could
    // run up the bill. Ring sends an event again if it's turned away.
    (api.defaultStage!.node.defaultChild as apigwv2.CfnStage).defaultRouteSettings = {
      throttlingRateLimit: 100, // requests a second
      throttlingBurstLimit: 300,
    };
    alarm(
      "UnusualTraffic",
      api.metricCount({ period: Duration.hours(1) }),
      50_000,
      "The API got at least 50,000 requests in an hour. Above 100 a second it turns requests away, doorbell events included."
    );

    // Family emails link to the visit page, so the senders need the full address.
    for (const sender of [worker, timer, weekly]) sender.addEnvironment("PUBLIC_URL", api.apiEndpoint);
    for (const checker of [fn, worker, weekly]) checker.addEnvironment("PLAN_REQUIRED", planRequired);

    // ── Outputs ──────────────────────────────────────────────────────────────
    // These map one-to-one to the four fields on the Ring Developer Portal
    // "Account linking" form. Copy each value into the matching portal field.
    new CfnOutput(this, "AccountLinkUrl", {
      value: `${api.apiEndpoint}/ring/link`,
      description: "Ring Dev Portal → Account Link URL (where Ring redirects users to link accounts)",
    });
    new CfnOutput(this, "AppHomepageUrl", {
      value: api.apiEndpoint,
      description: "Ring Dev Portal → App Homepage URL (where users manage their connection)",
    });
    new CfnOutput(this, "TokenExchangeUrl", {
      value: `${api.apiEndpoint}/oauth/token`,
      description: "Ring Dev Portal → Token Exchange URL (exchanges authorization codes for tokens)",
    });
    new CfnOutput(this, "WebhookUrl", {
      value: `${api.apiEndpoint}/webhooks/ring`,
      description: "Ring Dev Portal → Webhook URL (where Ring sends event notifications)",
    });
  }
}
