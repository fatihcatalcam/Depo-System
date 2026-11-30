'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { toast } from 'sonner';
import { reverseDeliveryAction } from '../actions';

interface Props {
  deliveryId: string;
  deliveryNo: string;
}

/**
 * Teslimat gecmisindeki "Geri al": yanlislikla girilen teslimati iptal eder.
 * Onay sorulur; parcalar stoga doner ve siparis teslim edilmemis sayilir.
 */
export function ReverseDeliveryButton({ deliveryId, deliveryNo }: Props) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  return (
    <button
      type="button"
      disabled={pending}
      className="text-xs font-medium text-red-600 underline disabled:opacity-50"
      onClick={() => {
        const message =
          `${deliveryNo} teslimatı geri alınsın mı?\n\n` +
          'Bu teslimattaki parçalar stoğa geri girer ve teslim edilmemiş sayılır. ' +
          'Sipariş durumu buna göre güncellenir.';
        if (!window.confirm(message)) return;
        startTransition(async () => {
          const result = await reverseDeliveryAction(deliveryId);
          if (result.ok) {
            toast.success(`${deliveryNo} geri alındı, parçalar stoğa döndü.`);
            router.refresh();
          } else {
            toast.error(result.error ?? 'Geri alınamadı.');
          }
        });
      }}
    >
      {pending ? 'Geri alınıyor...' : 'Geri al'}
    </button>
  );
}
