// Reads the active user session token and user object from an Express request.
export function getUserTokenFromSession(req) {
  if (req?.session && req.session.userToken && req.session.userData) {
    const lastActivity = req.session.lastActivity || 0;
    const sessionTimeout = 24 * 60 * 60 * 1000;
    if (Date.now() - lastActivity < sessionTimeout) {
      return {
        token: req.session.userToken,
        user: req.session.userData,
      };
    }
    delete req.session.userToken;
    delete req.session.userData;
    delete req.session.lastActivity;
  }
  return null;
}
