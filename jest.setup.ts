/**
 * Test bootstrap: force the reduced-motion path for every suite.
 *
 * The app animates on mount in `Sheet`, `Entrance`, `ScreenSwitch`, `Skeleton`,
 * `StatusPill`, `useMountPop` and `animateNextLayout`, and on press in `Button`,
 * `ListRow`, `TabBar` and `usePressScale`. A test that waits for one of those
 * animations depends on the machine it runs on. `useReducedMotion` and its
 * `{ reduced, known }` state are therefore mocked to the reduced answer here;
 * their own tests opt out with `jest.unmock`.
 */
jest.mock('./src/lib/useReducedMotion', () => ({
  useReducedMotion: () => true,
  useReducedMotionState: () => ({ reduced: true, known: true }),
}));
