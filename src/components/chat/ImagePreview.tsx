"use client";

import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Copy, Download, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { toast } from "sonner";
import { useIsIOS } from "@/hooks/use-is-ios";
import { useIsPWA } from "@/hooks/use-is-pwa";

interface ImagePreviewProps {
  imageUrl: string | null;
  onClose: () => void;
}

async function getImageBlob(imageUrl: string): Promise<Blob> {
  const response = await fetch(imageUrl);

  if (!response.ok) {
    throw new Error("Failed to load image");
  }

  return response.blob();
}

async function convertImageToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") {
    return blob;
  }

  const image = await loadImage(blob);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;

  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Unable to prepare image for clipboard");
  }

  context.drawImage(image, 0, 0);

  return new Promise((resolve, reject) => {
    canvas.toBlob((pngBlob) => {
      if (pngBlob) {
        resolve(pngBlob);
      } else {
        reject(new Error("Unable to prepare image for clipboard"));
      }
    }, "image/png");
  });
}

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();

    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Unable to prepare image for clipboard"));
    };
    image.src = url;
  });
}

function getFileExtension(type: string): string {
  if (type === "image/png") return "png";
  if (type === "image/jpeg") return "jpg";
  if (type === "image/gif") return "gif";
  if (type === "image/webp") return "webp";
  return "png";
}

export function ImagePreview({ imageUrl, onClose }: ImagePreviewProps) {
  const [isCopying, setIsCopying] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const isIOS = useIsIOS();
  const isPWA = useIsPWA();

  if (!imageUrl) return null;

  const handleCopyImage = async () => {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      toast.error("Image copy is not supported on this device");
      return;
    }

    setIsCopying(true);

    try {
      const blob = await getImageBlob(imageUrl);
      const clipboardBlob = await convertImageToPng(blob);

      await navigator.clipboard.write([
        new ClipboardItem({
          [clipboardBlob.type]: clipboardBlob,
        }),
      ]);

      toast.success("Image copied to clipboard");
    } catch (error) {
      console.error("Failed to copy image:", error);
      toast.error("Failed to copy image");
    } finally {
      setIsCopying(false);
    }
  };

  const handleDownloadImage = async () => {
    setIsDownloading(true);

    try {
      const blob = await getImageBlob(imageUrl);
      const extension = getFileExtension(blob.type);
      const file = new File([blob], `solo-chat-image-${Date.now()}.${extension}`, {
        type: blob.type || "image/png",
      });

      if (
        isIOS &&
        isPWA &&
        navigator.canShare?.({ files: [file] }) &&
        navigator.share
      ) {
        await navigator.share({
          files: [file],
          title: "Solo Chat image",
        });
        toast.success("Image ready to save");
        return;
      }

      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");

      link.href = downloadUrl;
      link.download = file.name;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);

      toast.success("Image download started");
    } catch (error) {
      console.error("Failed to download image:", error);
      toast.error("Failed to download image");
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Dialog open={!!imageUrl} onOpenChange={() => onClose()}>
      <DialogContent className="max-w-[95vw] max-h-[95vh] p-0 overflow-hidden bg-black/90 border-none">
        <Button
          onClick={onClose}
          variant="ghost"
          size="icon"
          className="absolute top-2 right-2 z-20 text-white hover:bg-white/20"
          aria-label="Close preview"
        >
          <X className="w-6 h-6" />
        </Button>
        <div className="absolute left-2 top-2 z-20 flex gap-2 rounded-lg bg-black/60 p-1 backdrop-blur">
          <Button
            onClick={handleCopyImage}
            variant="ghost"
            size="sm"
            className="h-9 text-white hover:bg-white/20"
            disabled={isCopying}
          >
            <Copy className="h-4 w-4" />
            <span className="ml-2">{isCopying ? "Copying" : "Copy"}</span>
          </Button>
          <Button
            onClick={handleDownloadImage}
            variant="ghost"
            size="sm"
            className="h-9 text-white hover:bg-white/20"
            disabled={isDownloading}
          >
            <Download className="h-4 w-4" />
            <span className="ml-2">
              {isDownloading ? "Saving" : "Download"}
            </span>
          </Button>
        </div>
        <div className="flex items-center justify-center w-full h-full p-4">
          <img
            src={imageUrl}
            alt="Full size preview"
            className="max-w-full max-h-[90vh] object-contain pt-12 sm:pt-0"
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
