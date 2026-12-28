import { useState } from 'react';
import { useAuthStore } from '../store/authStore';
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import ModelSelector from '../components/dashboard/ModelSelector';
import { getPreferredModel, setPreferredModel } from '../utils/modelPreference';
import { API_URL } from '../config';
import { authService } from '../services/authService';

export default function Settings() {
  const { user, logout } = useAuthStore();
  const [model, setModel] = useState(getPreferredModel);
  const justConnected = new URLSearchParams(window.location.search).get('connected') === 'google';
  // Connecting Google goes through Google with this account signed in: that proves control of both (a password account is never linked
  // by email alone).
  const connectGoogle = () => { window.location.href = `${API_URL}/auth/google?intent=link`; };
  const signOutEverywhere = () => { authService.logoutEverywhere().catch(() => {}).finally(logout); };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <h1 className="text-2xl font-bold text-zinc-900 mb-6 tracking-tight">Settings</h1>

      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <Input label="Full Name" defaultValue={user?.name} readOnly />
          <Input label="Email Address" defaultValue={user?.email} readOnly />
          <Button className="mt-2">Save Changes</Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>AI Model</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-zinc-400 mb-4">
            The model Veave uses when generating websites from the home page.
          </p>
          <ModelSelector selectedModel={model} onSelectModel={(m) => { setModel(m); setPreferredModel(m); }} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Account</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="mb-5 flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-zinc-800">Google sign-in</p>
              <p className="text-sm text-zinc-400">{user?.googleId ? 'Connected: you can sign in with Google.' : 'Not connected.'}{justConnected ? ' Google was connected to this account.' : ''}</p>
            </div>
            {user?.googleId ? null : <Button variant="outline" onClick={connectGoogle}>Connect Google</Button>}
          </div>
          <p className="text-sm text-zinc-400 mb-4">
            Sign out of your account on this device, or on every device where it is signed in.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" onClick={logout}>Sign Out</Button>
            <Button variant="outline" onClick={signOutEverywhere}>Sign out everywhere</Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
