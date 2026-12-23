# Third-party notices

## Ring Appstore Watchtower sample app

DoorCheck's account linking, webhook handling, token refresh, live view, sign-in, and AWS CDK stack are adapted from the [Ring Appstore Watchtower sample app](https://github.com/AmazonAppDev/ring-appstore-watchtower-sample). Files that started from it keep their original copyright and SPDX header.

```
MIT No Attribution

Copyright (c) 2026 Amazon

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Open-source packages

Each package is distributed under its own license. License texts are in `node_modules/<package>/` after `npm install`.

### Runtime

| Package | License | Project |
| --- | --- | --- |
| `@aws-sdk/client-dynamodb` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-lambda` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-s3` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-ses` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-sfn` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-sqs` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/client-ssm` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/lib-dynamodb` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@aws-sdk/s3-request-presigner` | Apache-2.0 | https://github.com/aws/aws-sdk-js-v3 |
| `@codegenie/serverless-express` | Apache-2.0 | https://github.com/CodeGenieApp/serverless-express |
| `dotenv` | BSD-2-Clause | https://github.com/motdotla/dotenv |
| `express` | MIT | https://github.com/expressjs/express |
| `web-push` | MPL-2.0 | https://github.com/web-push-libs/web-push |
| `aws-cdk-lib` | Apache-2.0 | https://github.com/aws/aws-cdk |
| `constructs` | Apache-2.0 | https://github.com/aws/constructs |

### Development

| Package | License | Project |
| --- | --- | --- |
| `aws-cdk` | Apache-2.0 | https://github.com/aws/aws-cdk |
| `vite` | MIT | https://github.com/vitejs/vite |
| `typescript` | Apache-2.0 | https://github.com/microsoft/TypeScript |
| `ts-node` | MIT | https://github.com/TypeStrong/ts-node |
| `@types/node` | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `concurrently` | MIT | https://github.com/open-cli-tools/concurrently |
| `esbuild` | MIT | https://github.com/evanw/esbuild |

For a full report including transitive dependencies, run `npx license-checker --summary`.
