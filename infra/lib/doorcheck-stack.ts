// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import * as path from "path";
import { Construct } from "constructs";
import {
  Stack,
  StackProps,
  Duration,
  RemovalPolicy,
  CfnOutput,
} from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";

export interface DoorCheckStackProps extends StackProps {
  /** Deployment stage, for example "staging" or "prod". Prefixes every resource name. */
  stage: string;
  ringClientId: string;
  /** Verified SES "From" address used to send passwordless sign-in codes. */
  sesFromEmail: string;
}

/**
 * Serverless stack for one DoorCheck stage:
 *   - 1 DynamoDB table (single-table design + StatusIndex GSI + TTL)
 *   - 1 Lambda (the Express backend, bundled with esbuild; frontend dist copied in)
 *   - 1 HTTP API Gateway proxying everything to the Lambda
 *   - 1 CloudWatch log group (30-day retention)
 *
 * The visit pipeline (queue, timers, notifications, Alexa) gets added here as
 * the backlog lands. See docs/ARCHITECTURE.md.
 */
export class DoorCheckStack extends Stack {
  constructor(scope: Construct, id: string, props: DoorCheckStackProps) {
    super(scope, id, props);

    const { stage } = props;
    const name = `doorcheck-${stage}`;
    // Prod keeps its table and logs if the stack is ever deleted; other
    // stages clean up after themselves.
    const removalPolicy = stage === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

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
        // Verified SES sender for passwordless sign-in code emails.
        SES_FROM_EMAIL: props.sesFromEmail,
        // The Lambda serves the SPA itself, so the frontend origin is "" (same origin).
        FRONTEND_URL: "",
      },
      bundling: {
        format: OutputFormat.ESM,
        target: "node22",
        // Some dependencies (e.g. @codegenie/serverless-express) are CommonJS and
        // use `require()` internally. esbuild's CJS→ESM output drops the real
        // `require`, so we recreate it from `module` via a banner. Without this
        // the Lambda throws `Dynamic require of "util" is not supported` at init.
        // Keep single quotes inside it: on Windows the shell strips double quotes.
        banner: "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);",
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

    table.grantReadWriteData(fn);

    // Read this stage's secrets. Decryption goes through the AWS managed SSM
    // key, which needs no extra permission.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParametersByPath"],
        resources: [
          this.formatArn({ service: "ssm", resource: "parameter", resourceName: secretsPath.slice(1) }),
          this.formatArn({ service: "ssm", resource: "parameter", resourceName: `${secretsPath.slice(1)}/*` }),
        ],
      })
    );

    // Allow the Lambda to send sign-in code emails via SES. The SES_FROM_EMAIL
    // identity must be verified in SES (and, while the account is in the SES
    // sandbox, recipient addresses must be verified too).
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: ["*"],
      })
    );

    // ── HTTP API Gateway (catch-all → Lambda) ────────────────────────────────
    const integration = new HttpLambdaIntegration("ApiIntegration", fn);
    const api = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: name,
      defaultIntegration: integration,
    });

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
