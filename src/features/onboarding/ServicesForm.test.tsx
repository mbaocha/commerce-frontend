import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import ServicesForm from './ServicesForm';

const { loadServices, saveServices } = vi.hoisted(() => ({
  loadServices: vi.fn<typeof import('@/app/actions/services').loadServices>(),
  saveServices: vi.fn<typeof import('@/app/actions/services').saveServices>(),
}));

const { publishImage } = vi.hoisted(() => ({ publishImage: vi.fn() }));
vi.mock('@/app/actions/serviceImages', () => ({
  loadServiceImage: async () => ({ success: true, revision: null, image: null }),
  publishServiceImage: publishImage,
}));

vi.mock('@/app/actions/organization', () => ({
  loadOrganization: async () => ({ success: true, data: { country: 'GB' } }),
}));

vi.mock('@/app/actions/services', () => ({
  loadServices,
  loadServiceCategories: async () => ({ success: true, categories: ['Consultations'] }),
  saveServices,
}));

it('creates and edits services without a separate booking-information action', async () => {
  const savedService = {
    id: 42,
    name: 'Consultation',
    price: 50,
    duration: 30,
    durationMinutes: 30,
    details: '',
    reservationFee: 0,
    category: null,
  };
  loadServices
    .mockResolvedValueOnce({ success: true, data: [] })
    .mockResolvedValue({ success: true, data: [savedService] });
  saveServices.mockResolvedValue({
    success: true,
    message: 'Services saved successfully',
    createdServiceIds: [savedService.id],
  });

  render(<ServicesForm mode="settings" />);
  await screen.findByRole('option', { name: 'Consultations' });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  });

  expect(screen.getByRole('heading', { name: 'Add New Service' })).toBeVisible();
  expect(screen.queryByText('Booking information', { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText('Save service and add information')).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: 'Consultation' } });
  fireEvent.change(screen.getByLabelText('Price'), { target: { value: '50' } });
  fireEvent.change(screen.getByLabelText('Duration (minutes)'), { target: { value: '30' } });
  const [, addService] = screen.getAllByRole('button', { name: 'Add Service' });
  fireEvent.click(addService!);

  expect(await screen.findByText('Service added')).toBeVisible();
  expect(saveServices).toHaveBeenCalledTimes(1);
  expect(saveServices).toHaveBeenCalledWith([{
    name: 'Consultation',
    price: '50',
    duration: '30',
    details: '',
    reservationFee: '',
    category: null,
  }]);
  expect(screen.queryByRole('button', { name: /Booking information for/ })).not.toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  });

  expect(screen.getByRole('heading', { name: 'Edit Service' })).toBeVisible();
  expect(screen.getByLabelText('Service Name')).toHaveValue('Consultation');

  publishImage.mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ success: true, revision: 'test', image: { id: 'test', alt: 'Example' } })
    .mockResolvedValueOnce({ success: true, revision: null, image: null });
  fireEvent.change(screen.getByLabelText(/PNG or JPEG/), { target: { files: [new File(['test'], 'a.png', { type: 'image/png' })] } });
  fireEvent.change(screen.getByLabelText('Image description'), { target: { value: 'Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Publish image' }));

  expect(await screen.findByText(/Unable to verify publication/)).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Publish image' }));

  expect(await screen.findByText('Image published.')).toBeVisible();
  expect(screen.getByText('Published description: Example')).toBeVisible();
  expect(publishImage).toHaveBeenCalledWith(42, null, expect.any(FormData));

  fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));

  expect(await screen.findByText('Image removed.')).toBeVisible();
  expect(publishImage).toHaveBeenLastCalledWith(42, 'test', null);

  fireEvent.click(screen.getByRole('button', { name: 'Update Service' }));

  expect(await screen.findByText('Service updated')).toBeVisible();
  expect(saveServices).toHaveBeenLastCalledWith([{
    id: 42,
    name: 'Consultation',
    price: '50',
    duration: '30',
    details: '',
    reservationFee: '0',
  }]);
});
