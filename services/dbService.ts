import { createClient } from '@supabase/supabase-js';
import { UserProfile, ParkingReport } from "../types.ts";

// Access variables injected by Vite
const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || '';

const supabase = (supabaseUrl && supabaseAnonKey) 
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;

export const dbService = {
  async saveProfile(profile: UserProfile): Promise<UserProfile> {
    if (!supabase) {
      const offlineProfile = { ...profile, lastSynced: Date.now(), id: profile.id || crypto.randomUUID() };
      localStorage.setItem('auspark_profile_v3', JSON.stringify(offlineProfile));
      return offlineProfile;
    }

    try {
      const { data, error } = await supabase
        .from('profiles')
        .upsert({
          email: profile.email,
          full_name: profile.fullName,
          has_disability_permit: profile.hasDisabilityPermit,
          has_resident_permit: profile.hasResidentPermit,
          has_loading_vehicle: profile.hasLoadingVehicle,
          has_horse_carriage: profile.hasHorseCarriage,
          has_bus_permit: profile.hasBusPermit,
          has_taxi_permit: profile.hasTaxiPermit,
          resident_area: profile.residentArea,
          last_synced: new Date().toISOString()
        }, { onConflict: 'email' })
        .select()
        .single();

      if (error) {
        console.error("Supabase upsert error:", error);
        throw new Error(`Supabase Error: ${error.message}`);
      }

      const updatedProfile: UserProfile = {
        id: data.id,
        fullName: data.full_name,
        email: data.email,
        hasDisabilityPermit: data.has_disability_permit,
        hasResidentPermit: data.has_resident_permit,
        hasLoadingVehicle: data.has_loading_vehicle,
        hasHorseCarriage: data.has_horse_carriage,
        hasBusPermit: data.has_bus_permit,
        hasTaxiPermit: data.has_taxi_permit,
        residentArea: data.resident_area,
        lastSynced: new Date(data.last_synced).getTime()
      };

      localStorage.setItem('auspark_profile_v3', JSON.stringify(updatedProfile));
      return updatedProfile;
    } catch (err: any) {
      console.warn("Supabase saveProfile connection failed, falling back to local storage:", err);
      // Fallback: save locally and let the user continue using the app
      const offlineProfile = { 
        ...profile, 
        lastSynced: profile.lastSynced || Date.now(), 
        id: profile.id || crypto.randomUUID() 
      };
      localStorage.setItem('auspark_profile_v3', JSON.stringify(offlineProfile));
      return offlineProfile;
    }
  },

  async saveReport(report: ParkingReport): Promise<{ success: boolean; imageUrl?: string; error?: string }> {
    if (!supabase) {
      throw new Error('Database not configured. Please check SUPABASE_URL and SUPABASE_ANON_KEY environment variables.');
    }

    try {
      let imageUrl: string | undefined;

      if (report.imageData && report.imageAttached) {
        try {
          const base64Data = report.imageData.split(',')[1];
          const byteCharacters = atob(base64Data);
          const byteNumbers = new Array(byteCharacters.length);
          for (let i = 0; i < byteCharacters.length; i++) {
            byteNumbers[i] = byteCharacters.charCodeAt(i);
          }
          const byteArray = new Uint8Array(byteNumbers);
          const blob = new Blob([byteArray], { type: 'image/jpeg' });
          const fileName = `report-${Date.now()}-${Math.random().toString(36).substr(2, 9)}.jpg`;
          
          const { data: uploadData, error: uploadError } = await supabase.storage
            .from('parking-sign-images')
            .upload(fileName, blob, {
              contentType: 'image/jpeg',
              cacheControl: '3600',
              upsert: false
            });

          if (uploadError) {
            throw new Error(`Image upload failed: ${uploadError.message}`);
          }

          const { data: urlData } = supabase.storage
            .from('parking-sign-images')
            .getPublicUrl(fileName);
          
          imageUrl = urlData.publicUrl;
        } catch (uploadErr: any) {
          console.error('Image upload error:', uploadErr);
        }
      }

      const { data, error } = await supabase
        .from('reports')
        .insert({
          user_email: report.userEmail,
          issue_category: report.issueCategory,
          description: report.description,
          ai_summary: report.aiSummary,
          ai_explanation: report.aiExplanation,
          timestamp: new Date(report.timestamp).toISOString(),
          image_attached: !!imageUrl,
          image_url: imageUrl,
          source: report.source
        })
        .select()
        .single();

      if (error) {
        throw new Error(`Database save failed: ${error.message}`);
      }

      return { success: true, imageUrl: imageUrl };
    } catch (err: any) {
      return { success: false, error: err.message || 'Unknown error' };
    }
  },

  async deleteProfile(email: string): Promise<void> {
    if (!supabase) {
      throw new Error('Database not configured. Please check SUPABASE_URL and SUPABASE_ANON_KEY environment variables.');
    }
    const { error } = await supabase
      .from('profiles')
      .delete()
      .eq('email', email);
    if (error) {
      throw new Error(`Profile deletion failed: ${error.message}`);
    }
  },

  async deleteUserCloudData(email: string): Promise<{
    configured: boolean;
    deletedReports: number;
    deletedImages: number;
  }> {
    const normalizedEmail = email.trim();
    if (!normalizedEmail) {
      throw new Error('Missing user email.');
    }

    if (!supabase) {
      return { configured: false, deletedReports: 0, deletedImages: 0 };
    }

    // 1. Find all reports and attached storage image paths for this user
    const { data: userReports, error: fetchError } = await supabase
      .from('reports')
      .select('id, image_url')
      .eq('user_email', normalizedEmail);

    if (fetchError) {
      throw new Error(`Could not fetch cloud reports: ${fetchError.message}`);
    }

    const reportsList = userReports || [];
    const bucketMarker = '/parking-sign-images/';
    const storagePaths = reportsList
      .map((row) => {
        if (!row?.image_url || typeof row.image_url !== 'string') return null;
        try {
          const parsedUrl = new URL(row.image_url);
          const idx = parsedUrl.pathname.indexOf(bucketMarker);
          if (idx === -1) return null;
          const objectPath = parsedUrl.pathname.slice(idx + bucketMarker.length);
          return objectPath ? decodeURIComponent(objectPath) : null;
        } catch {
          return null;
        }
      })
      .filter((p): p is string => Boolean(p));

    // 2. Delete attached images before removing report rows so retries don't orphan files
    let deletedImages = 0;
    if (storagePaths.length > 0) {
      const { error: storageError } = await supabase.storage
        .from('parking-sign-images')
        .remove(storagePaths);
      if (storageError) {
        throw new Error(`Could not delete stored report images: ${storageError.message}`);
      }
      deletedImages = storagePaths.length;
    }

    // 3. Delete report rows for this email
    const { error: reportsDeleteError } = await supabase
      .from('reports')
      .delete()
      .eq('user_email', normalizedEmail);

    if (reportsDeleteError) {
      throw new Error(`Could not delete cloud reports: ${reportsDeleteError.message}`);
    }

    // 4. Delete the user profile row
    const { error: profileDeleteError } = await supabase
      .from('profiles')
      .delete()
      .eq('email', normalizedEmail);

    if (profileDeleteError) {
      throw new Error(`Could not delete cloud profile: ${profileDeleteError.message}`);
    }

    return {
      configured: true,
      deletedReports: reportsList.length,
      deletedImages,
    };
  },

  async fetchProfile(email: string): Promise<UserProfile | null> {
    if (!supabase) return null;
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('email', email)
        .single();
      if (error || !data) return null;
      return {
        id: data.id,
        fullName: data.full_name,
        email: data.email,
        hasDisabilityPermit: data.has_disability_permit,
        hasResidentPermit: data.has_resident_permit,
        hasLoadingVehicle: data.has_loading_vehicle,
        hasHorseCarriage: data.has_horse_carriage,
        hasBusPermit: data.has_bus_permit,
        hasTaxiPermit: data.has_taxi_permit,
        residentArea: data.resident_area,
        lastSynced: new Date(data.last_synced).getTime()
      };
    } catch (err) {
      console.warn("Supabase fetchProfile connection failed:", err);
      return null;
    }
  }
};