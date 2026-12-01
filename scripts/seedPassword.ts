/**
 * The one place the seed script gets its password from: the SEED_PASSWORD setting, and nowhere
 * else. There is no built-in default, so a value never has to be written into the repo.
 *
 * Four checks, in this order, before the seed opens any connection or changes any account:
 *   1. SEED_PASSWORD is present (not missing, empty or blank).
 *   2. It holds only the letters A-Z and a-z, the digits and the marks in ALLOWED_MARKS. Each of
 *      these was tried through node's env-file reader and arrives whole.
 *   3. It is as long as SEED_PASSWORD_LENGTH says. The person writes that number beside the
 *      password. A character outside the list is either refused by check 2 or, like a #, silently
 *      shortens the value before this code sees it: an unquoted # ends the value and drops the
 *      rest. What is left is often made only of allowed characters, so check 2 cannot see it; the
 *      length can. This code is handed one value and one length and cannot know where they came
 *      from, so a second line or a shell setting of the same length is not caught here. The seed
 *      makes the env-file check of seedEnvFile.ts before this one: it stops the run unless each
 *      setting is in the env file once, on its own line, holding the value handed here.
 *   4. It is at least MIN_LENGTH (6) characters long: the sign-in library refuses a shorter
 *      password (firebase-admin's isPassword), and it would do so only after the seed had read
 *      the first account. This is the last check, so a value of the wrong length is told so first.
 *
 * Kept in its own file so a test can prove the stops without ever running the seed (which writes
 * to the live sign-in project and database). Run that test with:  npm run test:seed
 */

/** Besides the letters A-Z, a-z and the digits: the marks that were proved to survive node's env-file reader unquoted, first, in the middle and last. */
export const ALLOWED_MARKS = ['!', '@', '%', '^', '*', '-', '_', '+', '=', '.', ',', ':', '?']

/** The shortest password the sign-in library accepts (firebase-admin: "at least 6 characters"). */
export const MIN_LENGTH = 6

// One list: the pattern is built from ALLOWED_MARKS, so a mark cannot be in one and not the other.
const ALLOWED = new RegExp(
  '^[A-Za-z0-9' + ALLOWED_MARKS.map((mark) => mark.replace(/[\\\]^-]/g, '\\$&')).join('') + ']+$',
)

// The three usual reasons the length does not match, in plain words (each was tried through node's
// env-file reader): the file read a character differently, a setting is also set in the shell, or
// a name is written twice in the file.
const USUAL_CAUSES =
  'The usual causes are: a character the env file read differently from what you wrote (an ' +
  'unquoted # ends the value and drops the rest); SEED_PASSWORD or SEED_PASSWORD_LENGTH also set ' +
  'in the shell, which wins over the file; or one of the two names written twice in the file, ' +
  'where the lower line counts.'

export function seedPassword(env: Record<string, string | undefined>): string {
  const value = env.SEED_PASSWORD
  if (value === undefined || value.trim() === '') {
    throw new Error(
      'SEED_PASSWORD is not set. Put it in .env.local (or in .env when there is no .env.local), ' +
        'the file the seed command loads. A SEED_PASSWORD or SEED_PASSWORD_LENGTH already set in ' +
        'the shell, even an empty one, wins over that file, so unset it there. So does a second, ' +
        'empty line of the same name lower in the file: the lower line counts, so delete it. So does ' +
        'a value that begins with a #: an unquoted # ends the value, so nothing is left of it. The ' +
        'owner gives out the value.',
    )
  }
  if (!ALLOWED.test(value)) {
    throw new Error(
      'SEED_PASSWORD holds a character the seed does not accept. A password for the seed may hold ' +
        'only the letters A to Z and a to z, the digits 0 to 9, and these marks: ' +
        ALLOWED_MARKS.join(' ') +
        '. Write it in the env file with no quotes and no spaces around it, and do not use a #, a ' +
        'quote, a backslash or a space. A character outside this list is either refused or, like ' +
        'a #, silently shortens the value; SEED_PASSWORD_LENGTH catches a shortened value. The ' +
        'value is not shown here. The owner gives out the value.',
    )
  }
  const asked = env.SEED_PASSWORD_LENGTH
  if (asked === undefined || !/^[0-9]+$/.test(asked)) {
    throw new Error(
      'SEED_PASSWORD_LENGTH is not set, or is not a whole number written in plain digits. Put it ' +
        'in the same env file, under SEED_PASSWORD: the number of characters of the password you ' +
        'meant. It is there so that a value the env file read differently from what you wrote is ' +
        'caught before any account is changed. ' +
        USUAL_CAUSES,
    )
  }
  const meant = Number(asked)
  const arrived = Array.from(value).length
  if (arrived !== meant) {
    // Says the two lengths differ and gives only the count the seed measured. The number written on
    // the length line is never echoed: a password typed there by mistake would be shown.
    throw new Error(
      `The password that arrived is ${arrived} characters long, which is not the length ` +
        'SEED_PASSWORD_LENGTH gives. That number is not shown here. SEED_PASSWORD_LENGTH is the ' +
        'number of characters of the password you meant, so that a value the env file read ' +
        'differently from what you wrote is caught before any account is changed. ' +
        USUAL_CAUSES +
        ' Nothing was changed.',
    )
  }
  if (arrived < MIN_LENGTH) {
    // The sign-in service holds no password this short, so this is never the current one: the
    // reader is sent to the owner for it, never told to make one up (only the owner changes it).
    throw new Error(
      `SEED_PASSWORD must be at least ${MIN_LENGTH} characters long: the sign-in service accepts ` +
        'no shorter password, so this is not the current demo password. Ask the owner for the ' +
        'current password and write it, with its length in SEED_PASSWORD_LENGTH, in the env file; ' +
        'do not make up another, since only the owner changes the password. The value is not ' +
        'shown here. Nothing was changed.',
    )
  }
  return value
}

/**
 * The seed's closing line. It gives the password's length in characters and never the value or any
 * part of it. For a value seedPassword accepts, one character is one unit, so the count is exact.
 */
export function seedDoneLine(password: string): string {
  const length = Array.from(password).length
  return `Every seeded account has the password set in SEED_PASSWORD (${length} characters long).`
}
