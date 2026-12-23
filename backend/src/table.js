import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

/** The DynamoDB client and table name shared by db.js and visitStore.js. */

const client = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-2" });

export const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

// Deployed Lambdas get DYNAMODB_TABLE from the stack. Local dev falls back to
// the staging table.
export const TABLE = process.env.DYNAMODB_TABLE || "doorcheck-staging";
