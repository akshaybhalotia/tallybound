/**
 * The places of the app, for the shell, the tabs and the palette (review
 * C.2.11). Each list is here one time.
 */

/** A screen, with its path, its label, and its number key or tab icon. */
export type Place = {
  path: string;
  label: string;
  key?: string;
  icon?: string;
  household?: boolean;
};

// The main screens, with the number key that opens each screen. Only a
// household has the Members screen.
export const MAIN_PLACES: readonly Place[] = [
  {path: '/', label: 'Log', key: '1', icon: 'tab-log'},
  {path: '/budget', label: 'Budget', key: '2', icon: 'tab-budget'},
  {path: '/analytics', label: 'Analytics', key: '3', icon: 'tab-analytics'},
  {path: '/books', label: 'Books', key: '4', icon: 'tab-books'},
  {path: '/members', label: 'Members', key: '5', household: true},
];

// The tabs: the main screens with an icon, then More.
export const TABS: readonly Place[] = [
  ...MAIN_PLACES.filter(p => p.icon),
  {path: '/settings', label: 'More', icon: 'tab-more'},
];

// The other screens that the palette opens.
export const OTHER_PLACES: readonly Place[] = [
  {path: '/notifications', label: 'Notifications'},
  {path: '/settings', label: 'Settings'},
  {path: '/settings/devices', label: 'Signed-in devices'},
  {path: '/settings/lock', label: 'App lock'},
  {path: '/settings/export', label: 'Export'},
  {path: '/settings/backups', label: 'Backups'},
  {path: '/repeating', label: 'Repeating'},
  {path: '/budget/drafts', label: 'Drafts'},
  {path: '/budget/projection', label: 'Projection'},
  {path: '/budget/whatif', label: 'What-if'},
];

/**
 * Find the main screens for a workspace.
 *
 * @param household - True if the workspace is a household.
 * @returns The main screens. Members is in the list only for a household.
 */
export const mainPlaces = (household: boolean): Place[] =>
  MAIN_PLACES.filter(p => !p.household || household);
