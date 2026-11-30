/**
 * The one place the seed script gets its password from: the SEED_PASSWORD setting, and nowhere
 * else. There is no built-in default, so a value never has to be written into the repo.
 *
 * Kept in its own file so a test can prove the stop without ever running the seed (which writes to
 * the live sign-in project and database).
 */
export function seedPassword(env: Record<string, string | undefined>): string {
  const value = env.SEED_PASSWORD
  if (value === undefined || value.trim() === '') {
    throw new Error(
      'SEED_PASSWORD is not set. Put it in .env.local (or in .env when there is no .env.local), ' +
        'the file the seed command loads. The owner gives out the value.',
    )
  }
  return value
}
