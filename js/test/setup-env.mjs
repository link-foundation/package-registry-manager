// The suite must not wait for this Mac to be unlocked; tests that exercise
// the lock behavior inject their own reader.
process.env.PRM_IGNORE_SCREEN_LOCK = "1";
