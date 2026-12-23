import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { claimedItem } from "../src/db.js";

/** A customer who has linked their Ring account. Call it after replacing DynamoDB's `send`. */
export const saveLink = (userId, token) =>
  DynamoDBDocumentClient.prototype.send(new PutCommand({ TableName: "test", Item: claimedItem(userId, token) }));
