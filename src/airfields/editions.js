// When the stored airspace, US approach and US runway data run out, and what the screens say once they have. Change an end date here only in the same
// commit that loads the new edition: the date belongs to the data, so moving it alone would hide old data.
import { RUNWAY_ENDS_SOURCES } from './runway-ends.js';

/** NAV CANADA's Designated Airspace Handbook (airspace/data.js, airspace/dah/) and the FAA's airspace (airspace/faa/): both 0901Z 24 DEC 2026 to 0901Z 18 FEB 2027. */
export const AIRSPACE_ENDS = new Date('2027-02-18T09:01:00Z');

/** The FAA's coded approaches and US runway ends: one CIFP cycle, 28 days from 0901Z on its effective date. */
export const CIFP_ENDS = new Date(Date.parse(`${RUNWAY_ENDS_SOURCES['faa-cifp']?.effective}T09:01:00Z`) + 28 * 86_400_000);

// A date that can't be read counts as ended, so the screens warn rather than stay silent.
const ended = (now, end) => !(now.getTime() < end.getTime());
const dayWords = (date) => Number.isNaN(date.getTime()) ? 'on a date that can\'t be read' : new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(date);

/** The airspace's warning once its edition has ended, or null while it is current. */
export const airspaceOutOfDate = (now = new Date()) => (ended(now, AIRSPACE_ENDS) ? `Airspace out of date: its edition ended ${dayWords(AIRSPACE_ENDS)}` : null);

/** The US approaches' and runways' warning once their cycle has ended, or null while it is current. */
export const usDataOutOfDate = (now = new Date()) => (ended(now, CIFP_ENDS) ? `US approaches and runways out of date: FAA cycle ended ${dayWords(CIFP_ENDS)}` : null);
