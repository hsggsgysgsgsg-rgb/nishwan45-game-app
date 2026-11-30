const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(
      JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    ),
    databaseURL: process.env.FIREBASE_DATABASE_URL,
  });
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method not allowed" };
  }

  const authHeader = event.headers.authorization || "";
  const idToken = authHeader.replace("Bearer ", "");
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (e) {
    return { statusCode: 401, body: JSON.stringify({ error: "unauthorized" }) };
  }

  const body = JSON.parse(event.body || "{}");
  const POINTS_PER_WIN = 10;
  const pointsToAdd = body.won === true ? POINTS_PER_WIN : 0;

  if (pointsToAdd === 0) {
    return { statusCode: 200, body: JSON.stringify({ added: 0 }) };
  }

  const ref = admin.database().ref(`users/${decoded.uid}/points`);
  await ref.transaction((current) => (current || 0) + pointsToAdd);

  return {
    statusCode: 200,
    body: JSON.stringify({ added: pointsToAdd }),
  };
};
