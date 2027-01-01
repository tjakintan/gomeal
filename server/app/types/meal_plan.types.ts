import { MediaType } from "./food.types";

export const MEAL_TYPES = ["breakfast", "lunch", "dinner"] as const;
export type MealType = (typeof MEAL_TYPES)[number];

export type MealPlanPost = {
    post_id: number;
    user_sub: string;
    dish_name: string;
    dish_media_url: string;
    dish_media_type: MediaType;
    dish_difficulty: string;
    num_ingredients: number;
};

export type MealPlanCart = {
    cart_id: number;
    name: string;
    num_ingredients: number;
};

export type MealPlanSlot = {
    id: number;
    meal_type: MealType;
    note: string | null;
    /** null when nothing is attached, or when the user can no longer see the post */
    post: MealPlanPost | null;
    cart: MealPlanCart | null;
};

export type MealPlanDay = {
    id: number;
    date: string; // YYYY-MM-DD
    note: string | null;
    slots: MealPlanSlot[]; // breakfast, lunch, dinner; only the ones that exist
};

/** A field left out stays as it is, null clears it. */
export type UpdateMealPlanSlot = {
    note?: string | null;
    post_id?: number | null;
    cart_id?: number | null;
};
