import { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { authAPI } from '../lib/api';

const AuthContext = createContext(null);

// Pure JS SHA-256 fallback (highly compatible, works on non-secure HTTP / local IPs)
function sha256_pure(ascii) {
  function rightRotate(value, amount) {
    return (value >>> amount) | (value << (32 - amount));
  }
  var mathPow = Math.pow;
  var maxWord = mathPow(2, 32);
  var lengthProperty = 'length';
  var i, j;
  var result = '';
  var words = [];
  var asciiLength = ascii[lengthProperty] * 8;
  var hash = sha256_pure.h = sha256_pure.h || [];
  var k = sha256_pure.k = sha256_pure.k || [];
  var primeCounter = k[lengthProperty];
  var isComposite = {};
  for (var candidate = 2; primeCounter < 64; candidate++) {
    if (!isComposite[candidate]) {
      for (i = 0; i < 313; i += candidate) {
        isComposite[i] = 1;
      }
      hash[primeCounter] = (mathPow(candidate, .5) * maxWord) | 0;
      k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
    }
  }
  ascii += '\x80';
  while (ascii[lengthProperty] % 64 - 56) ascii += '\x00';
  for (i = 0; i < ascii[lengthProperty]; i++) {
    j = ascii.charCodeAt(i);
    if (j >> 8) return;
    words[i >> 2] |= j << ((3 - i % 4) * 8);
  }
  words[words[lengthProperty]] = ((asciiLength / maxWord) | 0);
  words[words[lengthProperty]] = (asciiLength | 0);
  for (j = 0; j < words[lengthProperty];) {
    var w = words.slice(j, j += 16);
    var oldHash = hash.slice(0);
    hash = hash.slice(0);
    for (i = 0; i < 64; i++) {
      var wItem = w[i];
      if (i >= 16) {
        var s0 = rightRotate(w[i - 15], 7) ^ rightRotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rightRotate(w[i - 2], 17) ^ rightRotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        wItem = w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var ch = (hash[4] & hash[5]) ^ (~hash[4] & hash[6]);
      var maj = (hash[0] & hash[1]) ^ (hash[0] & hash[2]) ^ (hash[1] & hash[2]);
      var sigma0 = rightRotate(hash[0], 2) ^ rightRotate(hash[0], 13) ^ rightRotate(hash[0], 22);
      var sigma1 = rightRotate(hash[4], 6) ^ rightRotate(hash[4], 11) ^ rightRotate(hash[4], 25);
      var temp1 = (hash[7] + sigma1 + ch + k[i] + wItem) | 0;
      var temp2 = (sigma0 + maj) | 0;
      hash = [(temp1 + temp2) | 0].concat(hash);
      hash[4] = (hash[4] + temp1) | 0;
    }
    for (i = 0; i < 8; i++) {
      hash[i] = (hash[i] + oldHash[i]) | 0;
    }
  }
  for (i = 0; i < 8; i++) {
    var hex = (hash[i] >>> 0).toString(16);
    while (hex[lengthProperty] < 8) hex = '0' + hex;
    result += hex;
  }
  return result;
}

// Highly compatible SHA-256 password hashing helper
async function hashPasswordWithSHA256(password) {
  try {
    if (window.crypto && crypto.subtle) {
      const msgBuffer = new TextEncoder().encode(password);
      const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (e) {
    console.warn("Web Crypto API not available. Falling back to pure JS hashing:", e);
  }
  return sha256_pure(password);
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [welcomeState, setWelcomeState] = useState({ visible: false, fading: false, name: '' });
  const welcomeTimersRef = useRef([]);

  const clearWelcomeTimers = useCallback(() => {
    welcomeTimersRef.current.forEach((id) => clearTimeout(id));
    welcomeTimersRef.current = [];
  }, []);

  const dismissWelcome = useCallback(() => {
    clearWelcomeTimers();
    setWelcomeState((prev) => ({ ...prev, fading: true }));
    const t = setTimeout(() => {
      setWelcomeState({ visible: false, fading: false, name: '' });
    }, 350);
    welcomeTimersRef.current.push(t);
  }, [clearWelcomeTimers]);

  const triggerWelcome = useCallback((name) => {
    clearWelcomeTimers();
    setWelcomeState({ visible: true, fading: false, name: name || '' });
    const fadeTimer = setTimeout(() => {
      setWelcomeState((prev) => ({ ...prev, fading: true }));
    }, 1750);
    const hideTimer = setTimeout(() => {
      setWelcomeState({ visible: false, fading: false, name: '' });
    }, 2200);
    welcomeTimersRef.current.push(fadeTimer, hideTimer);
  }, [clearWelcomeTimers]);

  useEffect(() => {
    checkAuth();
    return () => clearWelcomeTimers();
  }, [clearWelcomeTimers]);

  const checkAuth = async () => {
    const token = localStorage.getItem('zyntra_token');
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      const { data } = await authAPI.getMe();
      setUser(data.user);
    } catch {
      localStorage.removeItem('zyntra_token');
    } finally {
      setLoading(false);
    }
  };

  const login = async (email, password) => {
    const hashedPassword = await hashPasswordWithSHA256(password);
    const { data } = await authAPI.login({ email, password: hashedPassword });
    localStorage.setItem('zyntra_token', data.token);
    setUser(data.user);
    triggerWelcome(data.user?.name);
    return data;
  };

  const signup = async (name, email, password) => {
    const hashedPassword = await hashPasswordWithSHA256(password);
    const { data } = await authAPI.signup({ name, email, password: hashedPassword });
    localStorage.setItem('zyntra_token', data.token);
    setUser(data.user);
    return data;
  };

  const logout = () => {
    clearWelcomeTimers();
    setWelcomeState({ visible: false, fading: false, name: '' });
    localStorage.removeItem('zyntra_token');
    localStorage.removeItem('token');
    setUser(null);
  };

  const deleteAccount = async (confirmation) => {
    const { data } = await authAPI.deleteAccount(confirmation);
    clearWelcomeTimers();
    setWelcomeState({ visible: false, fading: false, name: '' });
    localStorage.removeItem('zyntra_token');
    localStorage.removeItem('token');
    setUser(null);
    return data;
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, signup, logout, deleteAccount, welcomeState, dismissWelcome }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
};
