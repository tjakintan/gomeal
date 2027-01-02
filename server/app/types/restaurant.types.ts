/** A square of the map, numbered like a map tile. */
export interface MapCell {
    zoom: number;
    x: number;
    y: number;
}

export interface Bounds {
    west: number;
    south: number;
    east: number;
    north: number;
}

/** What to search for. A place has to match one of these. */
export interface PlaceFilter {
    categories?: string[];
    foods?: string[];
    /** Words that all have to be in the name. */
    words?: string[];
}

/** A restaurant as Amazon Location finds it. */
export interface FoundRestaurant {
    place_id: string;
    name: string;
    cuisine: string | null;
    latitude: number;
    longitude: number;
    phone: string | null;
    website: string | null;
    address: string | null;
    /** One line for each group of days, like "Mon-Fri: 08:00 - 17:00". */
    hours: string[];
}

export interface Restaurant {
    id: number;
    name: string;
    description: string | null;
    cuisine: string | null;
    price_level: number | null;
    latitude: number;
    longitude: number;
    phone: string | null;
    website: string | null;
}

/** The table has no columns for these, so they are only known from a search. */
export interface MapRestaurant extends Restaurant {
    address: string | null;
    hours: string[];
}

export interface RestaurantDish {
    id: number;
    name: string;
    description: string | null;
    category: string | null;
}

export interface RestaurantDetails extends MapRestaurant {
    is_favorite: boolean;
    /** The average of everyone's latest rating. null: nobody rated it. */
    rating: number | null;
    rating_count: number;
    /** What the user gave it. */
    my_rating: number | null;
    dishes: RestaurantDish[];
}
