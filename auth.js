// MASTER DASHBOARD REGISTRY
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

function initializeSecurityMonitor() {
    if (isPublicPage) return;

    const activePhone = localStorage.getItem("activeUserPhone");
    const activeStaffId = localStorage.getItem("activeStaffId");
    const myLoginTime = localStorage.getItem("myLoginTime");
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

        // --- BRANCH 1: STAFF NAMESPACE MONITOR ---
        if (activeStaffId) {
            // Monitor Staff Sub-document
            db.collection('companies').doc(activePhone).collection('staff').doc(activeStaffId)
            .onSnapshot((doc) => {
                if (!doc.exists) {
                    forceLogout("Staff record no longer exists. Contact Administrator.");
                    return;
                }
                const data = doc.data();
                if (data.status === 'Terminated') {
                    forceLogout("Your access has been revoked by the administrator.");
                    return;
                }
            }, (error) => {
                console.error("Staff Monitor Error: ", error);
                forceLogout("Connection lost. Please login again.");
            });

            // Monitor ONLY Staff Active Session namespace (STAFF_{id})
            if (localSessionId) {
                db.collection('active_sessions').doc("STAFF_" + activeStaffId)
                .onSnapshot((doc) => {
                    if (doc.exists && doc.data().sessionId !== localSessionId) {
                        forceLogout("SECURITY ALERT: Your staff account was accessed from another device. Session closed.");
                    }
                });
            }

            const styleTag = document.getElementById('security-style-tag');
            if (styleTag) styleTag.remove(); 
            document.body.style.display = 'block';
            return; 
        }

        // --- BRANCH 2: OWNER NAMESPACE MONITOR ---
        // Monitor ONLY Owner Active Session namespace (OWNER_{phone})
        if (localSessionId) {
            db.collection('active_sessions').doc("OWNER_" + activePhone)
            .onSnapshot((doc) => {
                if (doc.exists && doc.data().sessionId !== localSessionId) {
                    forceLogout("SECURITY ALERT: Your account was accessed from another device. You have been logged out.");
                }
            });
        }

        db.collection('companies').doc(activePhone).onSnapshot((doc) => {
            if (!doc.exists) {
                forceLogout("Account not found. Please log in again.");
                return;
            }

            const data = doc.data();

            if (!doc.metadata.fromCache && myLoginTime && data.lastLoginTime && data.lastLoginTime !== myLoginTime) {
                forceLogout("SECURITY ALERT: Your account was accessed from another device. You have been logged out.");
                return;
            }

            const lastAccess = localStorage.getItem("lastAccessDate");
            const today = now.toDateString();
            if (lastAccess && lastAccess !== today) {
                forceLogout("Session expired at midnight. Please login again to sync offline data.");
                return;
            }
            localStorage.setItem("lastAccessDate", today);

            const licenseDate = new Date(data.licenseEndsAt || data.lockoutEndsAt || data.trialEndsAt);
            if (data.paymentStatus !== "PAID_ANNUAL" && data.paymentStatus !== "PAID" && now > licenseDate) {
                forceLogout("Your Business License has expired. Please contact Business Saarthi administration to renew.");
                return;
            }

            const styleTag = document.getElementById('security-style-tag');
            if (styleTag) styleTag.remove(); 
            document.body.style.display = 'block';
        }, (error) => {
            console.error("Security Monitor Error: ", error);
            window.location.replace('/login.html');
        });
    });
}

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

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeSecurityMonitor);
} else {
    initializeSecurityMonitor();
}
