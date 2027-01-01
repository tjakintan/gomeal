import ses from "@/services/ses";
import withMotto from "./motto";
import fs from "fs";
import path from "path";
import { SendEmailCommand } from "@aws-sdk/client-ses";

const email_html = withMotto(fs.readFileSync(
    path.join(__dirname, "../html", "content-moderation.html"),
    "utf-8"
));

const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "support@gomeal.org";

// Opens the app on the notification screen (app/open/notifications.tsx).
const APP_LINK = "gomeal://open/notifications";

export type ModerationEmail = {
    toEmail: string;
    what: "post" | "comment" | "bio" | "website";
    reason: string;
};

const escapeHtml = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Tells a user that their post, comment, bio or website was removed. */
const sendModerationEmail = async ({ toEmail, what, reason }: ModerationEmail) => {
    const title = `Your ${what} was removed`;

    const html = email_html
        .replace(/{{what}}/g, what)
        .replace(/{{reason}}/g, () => escapeHtml(reason))
        .replace(/{{support}}/g, SUPPORT_EMAIL)
        .replace(/{{link}}/g, APP_LINK);

    const text = [
        `Your ${what} was removed because it violates our policy. Please review our policy (https://gomeal.org/privacy) and terms of use.`,
        `Reason: ${reason}`,
        `If you believe this was wrong, contact ${SUPPORT_EMAIL} as soon as possible.`,
        "Please note that uploading things that violate our policy will result in termination of your account.",
        `View in GoMeal: ${APP_LINK}`,
    ].join("\n\n");

    await ses.send(
        new SendEmailCommand({
            Source: process.env.MODERATION_FROM_EMAIL,
            Destination: { ToAddresses: [toEmail] },
            Message: {
                Subject: { Data: title, Charset: "UTF-8" },
                Body: {
                    Html: { Data: html, Charset: "UTF-8" },
                    Text: { Data: text, Charset: "UTF-8" },
                },
            },
        })
    );
};

export default sendModerationEmail;
