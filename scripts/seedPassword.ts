/**
 * The one place the seed script gets its password from: the SEED_PASSWORD setting, and nowhere
 * else. There is no built-in default, so a value never has to be written into the repo.
 *
 * Kept in its own file so a test can prove the stop without ever running the seed (which writes to
 * the live sign-in project and database). Run that test with:  npm run test:seed
 */
export function seedPassword(env: Record<string, string | undefined>): string {
  const value = env.SEED_PASSWORD
  if (value === undefined || value.trim() === '') {
    throw new Error(
      'SEED_PASSWORD is not set. Put it in .env.local (or in .env when there is no .env.local), ' +
        'the file the seed command loads. A SEED_PASSWORD already set in the shell, even an empty ' +
        'one, wins over that file, so unset it there. The owner gives out the value.',
    )
  }
  return value
}

/**
 * The seed's closing line. It gives the password's length in characters and never the value or any
 * part of it, so a value cut short by an unquoted # in the env file, or carrying stray quotes, is
 * noticed by whoever ran the seed.
 */
export function seedDoneLine(password: string): string {
  const length = Array.from(password).length
  return `Every seeded account has the password set in SEED_PASSWORD (${length} characters long).`
}
