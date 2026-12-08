import { Amplify } from 'aws-amplify';
import {
  signIn as amplifySignIn,
  signOut as amplifySignOut,
  confirmSignIn,
  fetchAuthSession,
  getCurrentUser,
} from 'aws-amplify/auth';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { CookieStorage } from 'aws-amplify/utils';
import {
  safeNext,
  destinationForGroups,
  destinationUrl,
  shouldUseSharedCookies,
} from './rules.mjs';

const COOKIE_DOMAIN = '.atlantacreativeexchange.com';

const useSharedCookies = shouldUseSharedCookies(location.hostname);

if (useSharedCookies) {
  // Earlier builds stored tokens in localStorage. Drop them (tokens are not
  // copied) so users sign in again and get shared cookies.
  try {
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('CognitoIdentityServiceProvider.')) stale.push(k);
    }
    stale.forEach((k) => localStorage.removeItem(k));
  } catch {
    // localStorage unavailable; nothing to clean up.
  }
}

Amplify.configure({
  Auth: {
    Cognito: {
      userPoolId: 'us-east-1_tWSqSwGLe',
      userPoolClientId: '6pggj6o5ntaeqaukkfv9ii0av2',
    },
  },
});

// Must run AFTER Amplify.configure: configure re-sets the token provider's
// storage to the default (localStorage), which would override this.
if (useSharedCookies) {
  cognitoUserPoolsTokenProvider.setKeyValueStorage(
    new CookieStorage({
      domain: COOKIE_DOMAIN,
      path: '/',
      expires: 30,
      secure: true,
      sameSite: 'lax',
    }),
  );
}

class AuthError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function mapError(err) {
  const name = err && err.name;
  if (name === 'NotAuthorizedException' || name === 'UserNotFoundException') {
    return new AuthError('bad_credentials');
  }
  if (name === 'LimitExceededException' || name === 'TooManyRequestsException') {
    return new AuthError('throttled');
  }
  if (name === 'NetworkError' || (err && err.message === 'Network error')) {
    return new AuthError('network');
  }
  return new AuthError('other');
}

function nextFromStep(step) {
  if (step === 'DONE') return 'done';
  if (step === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') return 'newPassword';
  throw new AuthError('other');
}

async function signIn(email, password) {
  try {
    let signedIn = false;
    try {
      await getCurrentUser();
      signedIn = true;
    } catch {
      signedIn = false;
    }
    if (signedIn) await amplifySignOut();
    const res = await amplifySignIn({ username: email, password });
    return { next: nextFromStep(res.nextStep && res.nextStep.signInStep) };
  } catch (err) {
    throw err instanceof AuthError ? err : mapError(err);
  }
}

async function confirmNewPassword(newPassword) {
  try {
    const res = await confirmSignIn({ challengeResponse: newPassword });
    if (res.nextStep && res.nextStep.signInStep === 'DONE') return 'done';
    throw new AuthError('other');
  } catch (err) {
    throw err instanceof AuthError ? err : mapError(err);
  }
}

async function getDestination(nextParam) {
  const safe = safeNext(nextParam);
  if (safe) return safe;
  let groups;
  try {
    const session = await fetchAuthSession();
    groups = session.tokens?.accessToken?.payload?.['cognito:groups'];
  } catch {
    groups = undefined;
  }
  return destinationUrl(destinationForGroups(groups));
}

function cookiesWork() {
  try {
    const name = 'ace_cookie_test';
    const base = `${name}=1; path=/; domain=${COOKIE_DOMAIN}; max-age=60; samesite=lax`;
    document.cookie = location.protocol === 'https:' ? `${base}; secure` : base;
    const ok = document.cookie.split('; ').some((c) => c === `${name}=1`);
    document.cookie = `${name}=; path=/; domain=${COOKIE_DOMAIN}; max-age=0`;
    return ok;
  } catch {
    return false;
  }
}

async function signOut() {
  try {
    await amplifySignOut();
  } catch (err) {
    throw mapError(err);
  }
}

window.AceAuth = { signIn, confirmNewPassword, getDestination, cookiesWork, signOut };
