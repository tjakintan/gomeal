import dotenv from "dotenv";
import juice from "juice";

dotenv.config();

const MOTTO = process.env.MOTTO || "Your AI foodie";

/**
 * Prepares an email template: fills the {{motto}} line and moves the <style>
 * rules onto each element, since email clients often drop <style> blocks.
 */
const withMotto = (html: string) =>
    juice(html.replaceAll("{{motto}}", () => MOTTO));

export default withMotto;
