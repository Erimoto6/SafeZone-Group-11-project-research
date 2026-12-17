import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import { getAnalytics, isSupported } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-analytics.js';

const firebaseConfig = {
  apiKey: 'AIzaSyDxXylU0VonN4GlZ_mkGBoArnO8zLvFmrk',
  authDomain: 'safezone-e2f6b.firebaseapp.com',
  projectId: 'safezone-e2f6b',
  storageBucket: 'safezone-e2f6b.firebasestorage.app',
  messagingSenderId: '1065220998204',
  appId: '1:1065220998204:web:223a08dad8fe2128ae6f39',
  measurementId: 'G-K00TE0VCL4'
};

const app = initializeApp(firebaseConfig);

isSupported().then(supported => {
  if (supported) getAnalytics(app);
}).catch(error => {
  console.warn('Firebase Analytics could not initialize:', error.message);
});
