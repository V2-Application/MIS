import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ShieldOff } from 'lucide-react';

export default function Unauthorized() {
  const navigate = useNavigate();
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
      <ShieldOff size={28} className="text-red-400" />
      <h1 className="text-base font-semibold text-gray-800">Access Denied</h1>
      <p className="text-gray-400 text-xs max-w-xs text-center">
        You don't have permission to view this page. Contact your administrator to request access.
      </p>
      <button onClick={() => navigate(-1)}
        className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700">
        Go Back
      </button>
    </div>
  );
}
