import { Bounds, FoundRestaurant, PlaceFilter } from "@/types/restaurant.types";

// also by the names that the app has for them
const API_KEY = process.env.AWS_LOCATION_API_KEY || process.env.EXPO_PUBLIC_AWS_LOCATION_API_KEY;
const REGION = process.env.AWS_LOCATION_REGION || process.env.EXPO_PUBLIC_AWS_LOCATION_REGION || "us-east-2";

/** The most that Amazon gives for one search. There are no more pages after it. */
const MAX_RESULTS = 100;
const TIMEOUT_MS = 8000;

/** What counts as a restaurant when nothing else is asked for. Amazon takes 10 at most. */
const RESTAURANTS = [
    "restaurant",
    "casual_dining",
    "fine_dining",
    "fast_food",
    "bistro",
    "taqueria",
    "cafeteria",
    "take_out_and_delivery_only",
    "coffee_shop",
    "coffee-tea",
];

/** With a filter, such as for bakeries or bars, these do too. */
const FOOD_PLACES = new Set([
    ...RESTAURANTS,
    "family_restaurant",
    "bar_or_pub",
    "cocktail_lounge",
    "beer_garden",
    "brewery",
    "deli",
    "tea_house",
    "sweet_shop",
    "doughnut_shop",
    "bakery_and_baked_goods_store",
    "food_market-stall",
    "food-beverage_specialty_store",
    "specialty_food_store",
    "catering_and_other_food_services",
]);

interface PlaceResult {
    PlaceId: string;
    Title: string;
    Position?: [number, number];
    Address?: { Label?: string };
    Categories?: { Id: string; LocalizedName?: string; Name: string; Primary?: boolean }[];
    FoodTypes?: { LocalizedName: string }[];
    Contacts?: { Phones?: { Value?: string }[]; Websites?: { Value?: string }[] };
    OpeningHours?: { Display?: string[] }[];
}

const to_restaurant = (place: PlaceResult): FoundRestaurant | null => {
    const category = place.Categories?.find((c) => c.Primary);

    // offices and shops can have "restaurant" as a second category
    if (!place.Position || !category || !FOOD_PLACES.has(category.Id)) return null;

    const [longitude, latitude] = place.Position;
    return {
        place_id: place.PlaceId,
        name: place.Title.slice(0, 255),
        cuisine: (place.FoodTypes?.[0]?.LocalizedName ?? category.LocalizedName ?? category.Name).slice(0, 100),
        latitude,
        longitude,
        phone: place.Contacts?.Phones?.[0]?.Value?.slice(0, 50) ?? null,
        // a cut link would lead nowhere
        website: place.Contacts?.Websites?.find((w) => w.Value && w.Value.length <= 500)?.Value ?? null,
        // the label starts with the name
        address: place.Address?.Label?.replace(`${place.Title}, `, "") ?? null,
        hours: place.OpeningHours?.[0]?.Display ?? [],
    };
};

const search = async (path: "search-nearby" | "search-text", body: object): Promise<PlaceResult[]> => {
    if (!API_KEY) throw new Error("AWS_LOCATION_API_KEY is not set");

    const res = await fetch(`https://places.geo.${REGION}.amazonaws.com/v2/${path}?key=${API_KEY}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            ...body,
            MaxResults: MAX_RESULTS,
            AdditionalFeatures: ["Contact"],
            // the results are kept in the database, which their terms only allow with this
            IntendedUse: "Storage",
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`places_search_failed: ${res.status} ${await res.text()}`);

    return ((await res.json()) as { ResultItems?: PlaceResult[] }).ResultItems ?? [];
};

const nearby = ({ west, south, east, north }: Bounds, include: object) => search("search-nearby", {
    QueryPosition: [(west + east) / 2, (south + north) / 2],
    Filter: { BoundingBox: [west, south, east, north], ...include },
});

/** By words, in the ways that each find some that the others miss. This also finds what only looks a bit like them, so they have to be in the name. */
const by_words = async ({ west, south, east, north }: Bounds, words: string) => {
    const found = await Promise.all(["", " restaurant", " food"].map((kind) => search("search-text", {
        QueryText: words + kind,
        Filter: { BoundingBox: [west, south, east, north] },
    })));
    const needed = words.split(" ");
    return found.flat().filter(({ Title }) => needed.every((word) => Title.toLowerCase().includes(word)));
};

/** Searches Amazon Location for the restaurants inside these bounds. Each part of a filter is paid for. */
export const find_restaurants = async (bounds: Bounds, filter?: PlaceFilter): Promise<FoundRestaurant[]> => {
    const { categories, foods, words = [] } = filter ?? { categories: RESTAURANTS };
    const found = await Promise.all([
        categories ? nearby(bounds, { IncludeCategories: categories }) : [],
        foods ? nearby(bounds, { IncludeFoodTypes: foods }) : [],
        ...words.map((text) => by_words(bounds, text)),
    ]);
    const places = new Map(found.flat().map((place) => [place.PlaceId, place]));
    return [...places.values()].map(to_restaurant).filter((r): r is FoundRestaurant => r !== null);
};
