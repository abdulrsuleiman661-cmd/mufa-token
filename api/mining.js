import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient, GoogleAuth } from 'google-auth-library';

import {
  getApps,
  getApp,
  initializeApp
} from 'firebase-admin/app';

import { getAuth } from 'firebase-admin/auth';

import { Firestore, Timestamp, FieldValue } from "@google-cloud/firestore";

let googleClient;
let firebaseApp;
let firestoreDb;

function serializeMining(mining = {}) {
  const toMillis = value =>
    value && typeof value.toMillis === 'function'
      ? value.toMillis()
      : null;

  return {
    active: Boolean(mining.active),
    startedAt: toMillis(mining.startedAt),
    nextClaimAt: toMillis(mining.nextClaimAt),
    lastClaimAt: toMillis(mining.lastClaimAt)
  };
}

function getAdmin() {
  const projectId = process.env.GCP_PROJECT_ID;
  const projectNumber = process.env.GCP_PROJECT_NUMBER;
  const serviceAccountEmail =
    process.env.GCP_SERVICE_ACCOUNT_EMAIL;
  const poolId = process.env.GCP_WORKLOAD_IDENTITY_POOL_ID;
  const providerId =
    process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID;

  if (
    !projectId ||
    !projectNumber ||
    !serviceAccountEmail ||
    !poolId ||
    !providerId
  ) {
    throw new Error('Google Cloud identity configuration is incomplete');
  }

  if (!googleClient) {
    googleClient = ExternalAccountClient.fromJSON({
      type: 'external_account',

      audience:
        `//iam.googleapis.com/projects/${projectNumber}` +
        `/locations/global/workloadIdentityPools/${poolId}` +
        `/providers/${providerId}`,

      subject_token_type:
        'urn:ietf:params:oauth:token-type:jwt',

      token_url: 'https://sts.googleapis.com/v1/token',

      service_account_impersonation_url:
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`,

      subject_token_supplier: {
        getSubjectToken: () => getVercelOidcToken()
      }
    });

    if (!googleClient) {
      throw new Error('Could not create Google identity client');
    }
  }

  if (!firebaseApp) {
    const credential = {
      async getAccessToken() {
        const { token } = await googleClient.getAccessToken();

        if (!token) {
          throw new Error('Google access token was not returned');
        }

        const expiryDate = googleClient.credentials.expiry_date;

        return {
          access_token: token,
          expires_in: expiryDate
            ? Math.max(
                1,
                Math.floor((expiryDate - Date.now()) / 1000)
              )
            : 3600
        };
      },

      async getProjectId() {
        return projectId;
      }
    };

    firebaseApp = getApps().length
      ? getApp()
      : initializeApp({
          credential,
          projectId
        });
  }

  if (!firestoreDb) {
    firestoreDb = new Firestore({ projectId, auth: new GoogleAuth({ authClient: googleClient }) });
  }

  return {
    auth: getAuth(firebaseApp),
    db: firestoreDb
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  try {
    const header = req.headers.authorization || '';

    const token = header.startsWith('Bearer ')
      ? header.slice(7)
      : '';

    if (!token) {
      return res.status(401).json({
        error: 'Login required'
      });
    }

    const { auth, db } = getAdmin();

    const decoded = await auth.verifyIdToken(token);
    const uid = decoded.uid;

    const action = req.body?.action;
    const userRef = db.collection('users').doc(uid);

    if (!['status', 'start', 'stop', 'claim'].includes(action)) {
      return res.status(400).json({
        error: 'Invalid action'
      });
    }

    if (action === 'status') {
      const snap = await userRef.get();

      if (!snap.exists) {
        return res.status(404).json({
          error: 'Account not found'
        });
      }

      const data = snap.data();

      if (data.uid !== uid) {
        return res.status(403).json({
          error: 'Account mismatch'
        });
      }

      return res.status(200).json({
        balance: Number(data.balance || 0),
        totalMined: Number(data.totalMined || 0),
        mining: serializeMining(
          data.mining || { active: false }
        )
      });
    }

    const result = await db.runTransaction(async tx => {
      const snap = await tx.get(userRef);

      if (!snap.exists) {
        throw new Error('Account not found');
      }

      const data = snap.data();

      if (data.uid !== uid) {
        throw new Error('Account mismatch');
      }

      const mining = data.mining || { active: false };
      const now = Date.now();

      if (action === 'start') {
        if (mining.active) {
          return {
            message: 'Mining is already active',
            mining
          };
        }

        const nextClaimAt = mining.nextClaimAt ||
          Timestamp.fromMillis(
            now + 24 * 60 * 60 * 1000
          );

        const newMining = {
          ...mining,
          active: true,
          startedAt:
            mining.startedAt || Timestamp.fromMillis(now),
          nextClaimAt
        };

        tx.update(userRef, {
          mining: newMining,
          updatedAt: FieldValue.serverTimestamp()
        });

        return {
          message: 'Mining started',
          mining: newMining
        };
      }

      if (action === 'stop') {
        const newMining = {
          ...mining,
          active: false
        };

        tx.update(userRef, {
          mining: newMining,
          updatedAt: FieldValue.serverTimestamp()
        });

        return {
          message: 'Mining stopped',
          mining: newMining
        };
      }

      if (action === 'claim') {
        if (!mining.nextClaimAt) {
          throw new Error('Mining has not started');
        }

        const due = mining.nextClaimAt.toMillis();

        if (now < due) {
          throw new Error('Mining reward is not ready yet');
        }

        const balance = data.balance ?? 0;
        const totalMined = data.totalMined ?? 0;

        if (
          typeof balance !== 'number' ||
          !Number.isFinite(balance) ||
          balance < 0 ||
          typeof totalMined !== 'number' ||
          !Number.isFinite(totalMined) ||
          totalMined < 0
        ) {
          throw new Error('Invalid account balance');
        }

        const claimId = `${uid}_${due}`;
        const claimRef = db
          .collection('miningClaims')
          .doc(claimId);

        const claimSnap = await tx.get(claimRef);

        if (claimSnap.exists) {
          throw new Error(
            'This reward has already been claimed'
          );
        }

        const nextClaimAt = Timestamp.fromMillis(
          now + 24 * 60 * 60 * 1000
        );

        tx.update(userRef, {
          balance: balance + 1,
          totalMined: totalMined + 1,
          mining: {
            ...mining,
            active: Boolean(mining.active),
            lastClaimAt: Timestamp.fromMillis(now),
            nextClaimAt
          },
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.create(claimRef, {
          uid,
          amount: 1,
          type: 'mining',
          createdAt: FieldValue.serverTimestamp()
        });

        return {
          message: '1 MUFA credited',
          balance: balance + 1,
          totalMined: totalMined + 1,
          mining: {
            active: Boolean(mining.active),
            lastClaimAt: Timestamp.fromMillis(now),
            nextClaimAt
          }
        };
      }
    });

    if (result.mining) {
      result.mining = serializeMining(result.mining);
    }

    return res.status(200).json(result);

  } catch (error) {
    const message = error.message || 'Server error';

    if (
      message === 'Mining reward is not ready yet' ||
      message === 'Mining has not started' ||
      message === 'This reward has already been claimed' ||
      message === 'Account not found' ||
      message === 'Invalid account balance'
    ) {
      return res.status(400).json({
        error: message
      });
    }

    if (message === 'Account mismatch') {
      return res.status(403).json({
        error: message
      });
    }

    console.error('Mining API error:', error);

    return res.status(500).json({
      error: 'Server error'
    });
  }
}
