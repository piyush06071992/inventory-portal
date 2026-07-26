// MASTER DASHBOARD REGISTRY
const DASHBOARD_REGISTRY = {
    pos: { label: "SALE POINT (POS)", icon: "bi-cart-dash-fill", color: "color-emerald", url: "/sale-point.html" },
    enterStock: { label: "Enter Stock", icon: "bi-plus-circle-fill", color: "color-blue", url: "/enter-stock.html" },
    viewStock: { label: "View Stock", icon: "bi-eye-fill", color: "color-indigo", url: "/viewstock.html" },
    suppliers: { label: "Suppliers", icon: "bi-truck", color: "color-purple", url: "/suppliers.html" },
    businessDetails: { label: "Business Details", icon: "bi-gear-wide-connected", color: "color-orange", url: "/business-details.html" },
    manageBranches: { label: "Manage Branches", icon: "bi-diagram-3-fill", color: "color-teal", url: "/manage-branches.html" },
    manageStaff: { label: "Manage Staff", icon: "bi-people-fill", color: "color-teal", url: "/manage-staff.html" },
    expenses: { label: "Expenses", icon: "bi-wallet2", color: "color-red", url: "/expenses.html" },
    financeReports: { label: "Finance Reports", icon: "bi-bar-chart-line-fill", color: "color-emerald", url: "/finance-reports.html" },
    udhaarKhata: { label: "Udhaar Khata", icon: "bi-journal-bookmark-fill", color: "color-slate", url: "/udhaar-khata.html" }
};

// 0. Security Enforcer: Specify exact public pages (avoid wildcards like "staff-")
const currentPath = window.location.pathname;
const isPublicPage = currentPath.includes("login.html") || 
                     currentPath.includes("staff-login.html") || 
                     currentPath.includes("index.html") || 
                     currentPath.includes("billing.html") ||
                     currentPath.includes("receipt.html") ||
                     currentPath.includes("developer.html") || 
                     currentPath === "/";

// Identify if the current page is one of the dashboard hubs
const isOnDashboard = currentPath.includes("dashboard.html") || currentPath.includes("staff-dashboard.html");

if (!isPublicPage) {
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

if (typeof firebase !== 'undefined' && !firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
}

// Global reference to prevent duplicate snapshot listeners
let unsubscribeSnapshot = null;

function revealPage() {
    const styleTag = document.getElementById('security-style-tag');
    if (styleTag) styleTag.remove(); 
    if (document.body) {
        document.body.style.display = 'block';
    }
}

function checkMidnightSession() {
    const lastAccess = localStorage.getItem("lastAccessDate");
    const today = new Date().toDateString();
    if (lastAccess && lastAccess !== today) {
        forceLogout("Session expired at midnight. Please login again to sync data.");
        return false;
    }
    localStorage.setItem("lastAccessDate", today);
    return true;
}

function initializeSecurityMonitor() {
    if (isPublicPage) return;

    const activePhone = localStorage.getItem("activeUserPhone");
    const activeStaffId = localStorage.getItem("activeStaffId");
    const localSessionId = localStorage.getItem('deviceSessionId');

    if (!activePhone) {
        window.location.replace('/login.html');
        return;
    }

    firebase.auth().onAuthStateChanged(async (user) => {
        if (!user) {
            forceLogout("Authentication error. Please log in again.");
            return;
        }

        const db = firebase.firestore();
        const now = new Date();

        // Clean up any existing snapshot listener before attaching a new one
        if (unsubscribeSnapshot) {
            unsubscribeSnapshot();
            unsubscribeSnapshot = null;
        }

        // --- BRANCH 1: STAFF NAMESPACE MONITOR ---
        if (activeStaffId) {
            unsubscribeSnapshot = db.collection('companies').doc(activePhone).collection('staff').doc(activeStaffId)
            .onSnapshot(async (doc) => {
                if (!doc.exists) {
                    forceLogout("Staff record no longer exists. Contact Administrator.");
                    return;
                }
                const data = doc.data();

                // 1. Immediate Revocation Check
                if (data.status === 'Terminated') {
                    forceLogout("Your access has been revoked by the administrator.");
                    return;
                }

                // 2. Midnight Check for Staff
                if (!checkMidnightSession()) return;

                // 3. Single Device Enforcement
                if (!doc.metadata.fromCache) {
                    if (localSessionId && data.currentSessionId && data.currentSessionId !== localSessionId) {
                        forceLogout("SECURITY ALERT: Your staff account was accessed from another device. Session closed.");
                        return;
                    }
                }

                // 4. Parent Company Workspace Lock Check
                try {
                    const compDoc = await db.collection('companies').doc(activePhone).get();
                    if (compDoc.exists) {
                        const compData = compDoc.data();
                        const compLicenseDate = new Date(compData.licenseEndsAt || compData.lockoutEndsAt || compData.trialEndsAt || 0);
                        const compPaid = (compData.paymentStatus === "PAID_ANNUAL" || compData.paymentStatus === "PAID");
                        const compExpired = !compPaid && (now > compLicenseDate);
                        const compLocked = (compData.status === "LOCKED") || compExpired;

                        if (compLocked) {
                            if (isOnDashboard) {
                                revealPage();
                                return;
                            } else {
                                window.location.replace('/staff-dashboard.html');
                                return;
                            }
                        }
                    }
                } catch(err) {
                    console.warn("Parent company lock check warning:", err);
                }

                revealPage();
            }, (error) => {
                console.error("Staff Security Monitor Error: ", error);
                forceLogout("Connection lost. Please login again.");
            });
            return; 
        }

        // --- BRANCH 2: OWNER NAMESPACE MONITOR ---
        unsubscribeSnapshot = db.collection('companies').doc(activePhone).onSnapshot((doc) => {
            if (!doc.exists) {
                forceLogout("Account not found. Please log in again.");
                return;
            }

            const data = doc.data();

            // 1. Single Device Enforcement
            if (!doc.metadata.fromCache) {
                if (localSessionId && data.currentSessionId && data.currentSessionId !== localSessionId) {
                    forceLogout("SECURITY ALERT: Your account was accessed from another device. You have been logged out.");
                    return;
                }
            }

            // 2. Midnight Session Sync
            if (!checkMidnightSession()) return;

            // 3. License Expiration & Developer Lock Check
            const licenseDate = new Date(data.licenseEndsAt || data.lockoutEndsAt || data.trialEndsAt || 0);
            const isPaid = (data.paymentStatus === "PAID_ANNUAL" || data.paymentStatus === "PAID");
            const isExpired = !isPaid && (now > licenseDate);
            const isLocked = (data.status === "LOCKED") || isExpired;

            if (isLocked) {
                if (isOnDashboard) {
                    // Let dashboard.html render the greyed-out buttons and mandatory lock reasons!
                    revealPage();
                    return;
                } else {
                    // Block access to internal pages (POS, Stock, etc.) and redirect back to dashboard
                    window.location.replace('/dashboard.html');
                    return;
                }
            }

            revealPage();
        }, (error) => {
            console.error("Security Monitor Error: ", error);
            forceLogout("Connection lost or permission denied. Please login again.");
        });
    });
}

function forceLogout(message) {
    if (unsubscribeSnapshot) {
        unsubscribeSnapshot();
        unsubscribeSnapshot = null;
    }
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

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeSecurityMonitor);
} else {
    initializeSecurityMonitor();
}
