/**
 * The one place the seed script gets its password from: the SEED_PASSWORD setting, and nowhere
 * else. There is no built-in default, so a value never has to be written into the repo.
 *
 * The seed accepts only a password that an env file reads whole with nothing around it. Anything
 * else is refused, so nobody ends up with a password they did not mean through a quote, a # or a
 * backslash that the env file read differently from what they expected.
 *
 * Kept in its own file so a test can prove the stop without ever running the seed (which writes to
 * the live sign-in project and database). Run that test with:  npm run test:seed
 */

/** Besides the letters A-Z, a-z and the digits: the marks that were proved to survive node's env-file reader unquoted, first, in the middle and last. */
export const ALLOWED_MARKS = ['!', '@', '%', '^', '*', '-', '_', '+', '=', '.', ',', ':', '?']

const ALLOWED = /^[A-Za-z0-9!@%^*\-_+=.,:?]+$/

export function seedPassword(env: Record<string, string | undefined>): string {
  const value = env.SEED_PASSWORD
  if (value === undefined || value.trim() === '') {
    throw new Error(
      'SEED_PASSWORD is not set. Put it in .env.local (or in .env when there is no .env.local), ' +
        'the file the seed command loads. A SEED_PASSWORD already set in the shell, even an empty ' +
        'one, wins over that file, so unset it there. The owner gives out the value.',
    )
  }
  if (!ALLOWED.test(value)) {
    throw new Error(
      'SEED_PASSWORD holds a character the seed does not accept. A password for the seed may hold ' +
        'only the letters A to Z and a to z, the digits 0 to 9, and these marks: ' +
        ALLOWED_MARKS.join(' ') +
        '. Write it in the env file with no quotes and no spaces around it. A value with a #, a ' +
        'quote, a backslash or a space is refused because an env file does not read those the ' +
        'same way everyone expects. The value is not shown here. The owner gives out the value.',
    )
  }
  return value
}

/**
 * The seed's closing line. It gives the password's length in characters and never the value or any
 * part of it, so a value that reached the seed shorter than the person meant is noticed. For a
 * value seedPassword accepts, one character is one unit, so the count is exact.
 */
export function seedDoneLine(password: string): string {
  const length = Array.from(password).length
  return `Every seeded account has the password set in SEED_PASSWORD (${length} characters long).`
}
