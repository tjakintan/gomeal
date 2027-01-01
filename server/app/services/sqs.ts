const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs')

// No keys here: the SDK uses the instance's IAM role in production
// and your AWS env vars or ~/.aws profile locally.
const sqs = new SQSClient({ region: process.env.AWS_REGION ?? "us-east-2" });

export const sendToQueue = async (queueUrl: string, body: object): Promise<void> => {
    await sqs.send(
        new SendMessageCommand({
            QueueUrl: queueUrl,
            MessageBody: JSON.stringify(body),
        })
    );
};

export default sqs;