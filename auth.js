// MASTER DASHBOARD REGISTRY
// Update this list to automatically change buttons across the Owner Dashboard, Staff Dashboard, and Permission Matrix.
const DASHBOARD_REGISTRY = {
    pos: { label: "SALE POINT (POS)", icon: "bi-cart-dash-fill", color: "color-emerald", url: "/sale-point.html" },
    manageStock: { label: "Manage Stock", icon: "bi-box-seam-fill", color: "color-indigo", isModal: true, modalId: "stock-menu-modal" },
    suppliers: { label: "Suppliers", icon: "bi-truck", color: "color-purple", url: "/suppliers.html" },
    businessDetails: { label: "Business Details", icon: "bi-gear-wide-connected", color: "color-orange", url: "/business-details.html" },
    manageBranches: { label: "Manage Branches", icon: "bi-diagram-3-fill", color: "color-teal", url: "/manage-branches.html" },
    manageStaff: { label: "Manage Staff", icon: "bi-people-fill", color: "color-teal", url: "/manage-staff.html" },
    expenses: { label: "Expenses", icon: "bi-wallet2", color: "color-red", url: "/expenses.html" },
    financeReports: { label: "Finance Reports", icon: "bi-bar-chart-line-fill", color: "color-emerald", url: "/finance-reports.html" },
    udhaarKhata: { label: "Udhaar Khata", icon: "bi-journal-bookmark-fill", color: "color-slate", url: "/udhaar-khata.html" }
};

// 0. Security Enforcer: Bypass Owner Security on Public & Staff pages
const currentPath = window.location.pathname;
const isPublicPage = currentPath.includes("login.html") || 
                     currentPath.includes("index.html") || 
                     currentPath.includes("billing.html") ||
                     currentPath.includes("staff-") || 
                     currentPath.includes("receipt.html") ||
                     currentPath.includes("developer.html") || 
                     currentPath === "/";

if (!isPublicPage) {
    // Safely injects the hiding style without wiping the document to prevent UI flickering
    const style = document.createElement('style');
    style.id = 'security-style-tag';
    style.innerHTML = 'body { display: none !important; }';
    document.head.appendChild(style);
}

const firebaseConfig = {
    apiKey: "AIzaSyBuYDgbmycHMjHGupeoZV2lvv_Z0n7WyoY",
    authDomain: "business-saarthi.firebaseapp.com",
    databaseURL: "https://business-saarthi-default-rtdb.firebaseio.com",
    projectId: "business-saarthi",
    storageBucket: "business-saarthi.firebasestorage.app",
    messagingSenderId: "556256084111",
    appId: "1:556256084111:web:14e841b0e7bfff653170fa"
};

// 1. Initialize Firebase centrally
if (typeof firebase !== 'undefined' && !firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
}

// 2. UNIVERSAL SECURITY & SUBSCRIPTION MONITOR (FIRESTORE)
function initializeSecurityMonitor() {
    if (isPublicPage) return;

    // STAFF BYPASS: If a staff badge is detected, let them through!
    const isStaffSession = localStorage.getItem("activeStaffId");
    if (isStaffSession) {
        const styleTag = document.getElementById('security-style-tag');
        if (styleTag) styleTag.remove(); 
        document.body.style.display = 'block';
        return;
    }

    const activePhone = localStorage.getItem("activeUserPhone");
    if (!activePhone) {
        window.location.replace('/login.html');
        return;
    }

    // Wait for Firebase to securely attach the token BEFORE querying the database
    firebase.auth().onAuthStateChanged(async (user) => {
        if (!user) {
            forceLogout("Authentication error. Please log in again.");
            return;
        }

        const db = firebase.firestore();
        const uid = user.uid;

        // --- BULLETPROOF MULTI-TAB & NEW DEVICE ENGINE ---
        try {
            // Get the exact physical login timestamp from Firebase's core token
            const tokenResult = await user.getIdTokenResult();
            const currentAuthTime = tokenResult.claims.auth_time.toString();
            
            const storedAuthTime = localStorage.getItem('lastAuthTime');
            let localSession = localStorage.getItem('deviceSessionId');

            // We FORCE a new session ONLY if they truly logged in again, or if local storage is missing
            if (!localSession || currentAuthTime !== storedAuthTime) {
                localSession = Date.now().toString(36) + Math.random().toString(36).substr(2);
                localStorage.setItem('deviceSessionId', localSession);
                localStorage.setItem('lastAuthTime', currentAuthTime);
                
                // Write this new master session to the cloud to claim the account
                await db.collection('active_sessions').doc(uid).set({ 
                    sessionId: localSession 
                });
            }

            // Now safely start listening. 
            // All tabs open on THIS computer share the exact same `deviceSessionId` from localStorage.
            // They will peacefully coexist. But if a NEW phone logs in, the DB changes, and this computer gets kicked out.
            db.collection('active_sessions').doc(uid).onSnapshot(sessionDoc => {
                if (sessionDoc.exists) {
                    const dbSession = sessionDoc.data().sessionId;
                    if (dbSession && dbSession !== localStorage.getItem('deviceSessionId')) {
                        forceLogout("SECURITY ALERT: Your account was accessed from another device. You have been logged out.");
                        return;
                    }
                }
            });

        } catch(e) {
            console.error("Session sync error:", e);
        }

        // B. REAL-TIME COMPANY SUBSCRIPTION MONITOR
        db.collection('companies').doc(activePhone).onSnapshot((doc) => {
            if (!doc.exists) {
                forceLogout("Account not found. Please log in again.");
                return;
            }

            const data = doc.data();
            const now = new Date();

            // Midnight Check
            const lastAccess = localStorage.getItem("lastAccessDate");
            const today = now.toDateString();
            if (lastAccess && lastAccess !== today) {
                forceLogout("Session expired at midnight. Please login again to sync offline data.");
                return;
            }
            localStorage.setItem("lastAccessDate", today);

            // B2B Annual License Expiry Guard
            const licenseDate = new Date(data.licenseEndsAt || data.lockoutEndsAt || data.trialEndsAt);
            if (data.paymentStatus !== "PAID_ANNUAL" && data.paymentStatus !== "PAID" && now > licenseDate) {
                forceLogout("Your Business License has expired. Please contact Business Saarthi administration to renew.");
                return;
            }

            // IF ALL CHECKS PASS: Reveal the page safely
            const styleTag = document.getElementById('security-style-tag');
            if (styleTag) styleTag.remove(); 
            document.body.style.display = 'block';

        }, (error) => {
            console.error("Security Monitor Error: ", error);
            // Fallback: If permissions genuinely fail, send back to login
            window.location.replace('/login.html');
        });
    });
}

// Helper function to handle clean logouts
function forceLogout(message) {
    localStorage.clear();
    sessionStorage.clear();
    if (typeof firebase !== 'undefined' && firebase.auth) {
        firebase.auth().signOut().then(() => {
            if (message) alert(message);
            window.location.replace('/login.html');
        }).catch(() => {
            window.location.replace('/login.html');
        });
    } else {
        if (message) alert(message);
        window.location.replace('/login.html');
    }
}

// 3. Start the monitor automatically when the page loads
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeSecurityMonitor);
} else {
    initializeSecurityMonitor();
}
