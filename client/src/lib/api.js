import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

export const getImageUrl = (url) => {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  return url.startsWith('/') ? url : `/${url}`;
};

const api = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' },
});

// Attach JWT to every request
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('zyntra_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Handle 401 globally
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      localStorage.removeItem('zyntra_token');
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

// Auth
export const authAPI = {
  signup: (data) => api.post('/auth/signup', data),
  login: (data) => api.post('/auth/login', data),
  getMe: () => api.get('/auth/me'),
  getAccountSummary: () => api.get('/auth/account-summary'),
  deleteAccount: (confirmation) => api.delete('/auth/account', { data: { confirmation } }),
};

// Clothing
export const clothingAPI = {
  upload: (formData) =>
    api.post('/clothing', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
  getAll: (params) => api.get('/clothing', { params }),
  getOne: (id) => api.get(`/clothing/${id}`),
  update: (id, data) => api.put(`/clothing/${id}`, data),
  delete: (id) => api.delete(`/clothing/${id}`),
  getSimilar: (id) => api.get(`/clothing/${id}/similar`),
  tryOn: (formData) =>
    api.post('/clothing/tryon', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      responseType: 'blob',
    }),
};

// Outfits
export const outfitAPI = {
  create: (data) => api.post('/outfits', data),
  getAll: () => api.get('/outfits'),
  delete: (id) => api.delete(`/outfits/${id}`),
};

// Recommendations
export const recommendAPI = {
  get: (params) => api.get('/recommend', { params }),
  getStylistCritique: (data) => api.post('/recommend/stylist-critique', data),
  analyzeDestination: (data) => api.post('/recommend/analyze-destination', data),
};

// Image Search (Zyntra Web Finder)
export const imageSearchAPI = {
  search: (q, category) => api.get('/imagesearch', { params: { q, category } }),
};

// Virtual Try-On (outfit-level & 3D AI Hologram)
export const tryOnAPI = {
  generate: (data) => api.post('/tryon/generate', data),
  getStatus: (jobId) => api.get(`/tryon/${jobId}`),
  generateHologram: (data) => api.post('/tryon/hologram', data),
  getHologramStatus: (jobId) => api.get(`/tryon/hologram/${jobId}`),
};

// AI Service base (for avatar thumbnails, etc.)
export const AI_BASE = import.meta.env.VITE_AI_URL || `http://${typeof window !== 'undefined' ? window.location.hostname : 'localhost'}:8001`;

export default api;
