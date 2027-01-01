import db from "@/services/db";

export const create_bug_report = async (
    user_sub: string,
    section: string,
    message: string,
    image_url?: string | null
): Promise<boolean> => {

    const result = await db.query(
        `INSERT INTO bug_reports (
            user_sub,
            section,
            message,
            image_url
        )
        VALUES ($1, $2, $3, $4)`,
        [
            user_sub,
            section,
            message,
            image_url ?? null,
        ]
    );

    return result.rowCount === 1;
};