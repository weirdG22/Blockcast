import type { Project, Transcript } from "@/lib/project/types";

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  createdAt: number;
  durationSeconds: number;
  trackCount: number;
}

/**
 * Storage abstraction. `LocalStorageBackend` (OPFS + IndexedDB) is the only implementation today;
 * a cloud backend (e.g. Vercel Blob / S3 + a database) can implement the same interface later.
 */
export interface StorageBackend {
  readonly kind: "local" | "cloud";
  /** False when we fell back to memory (data will not survive a reload). */
  readonly persistent: boolean;
  init(): Promise<void>;

  putSourceFile(id: string, data: Blob, onProgress?: (fraction: number) => void): Promise<void>;
  getSourceFile(id: string): Promise<Blob | undefined>;
  deleteSourceFile(id: string): Promise<void>;

  putPeaks(id: string, base: Int16Array[]): Promise<void>;
  getPeaks(id: string): Promise<Int16Array[] | undefined>;

  saveProject(p: Project): Promise<void>;
  loadProject(id: string): Promise<Project | undefined>;
  listProjects(): Promise<ProjectSummary[]>;
  deleteProject(id: string): Promise<void>;

  saveTranscript(t: Transcript): Promise<void>;
  getTranscripts(projectId: string): Promise<Transcript[]>;
  deleteTranscript(projectId: string, key: string): Promise<void>;

  getSetting<T>(key: string): Promise<T | undefined>;
  setSetting<T>(key: string, value: T): Promise<void>;

  estimate(): Promise<{ usage: number; quota: number } | undefined>;
}
