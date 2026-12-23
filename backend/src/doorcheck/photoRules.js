/**
 * How long a household's photos are kept (docs/PRODUCT_SPEC.md 4.7). The owner
 * picks one of these.
 *
 *   household.photoDays:   7, or missing for 30
 *   household.photoChange: { id, startedAt } while a new choice is being applied
 *                          to the photos already stored. It stays if that fails,
 *                          so the owner can finish it.
 */
export const PHOTO_DAYS = [7, 30];
export const DAY_MS = 24 * 60 * 60 * 1000;

// Longer than the API Lambda can run, so a change this old isn't running anymore.
const CHANGE_RUNS_MS = 60 * 1000;

export const photoDays = (household) => (household.photoDays === 7 ? 7 : 30);

export const isChanging = ({ photoChange }, now) => Boolean(photoChange) && now - photoChange.startedAt < CHANGE_RUNS_MS;

/** Whether a photo from `takenAt` should be kept. */
export const isKept = (takenAt, days, now) => now - takenAt < days * DAY_MS;
