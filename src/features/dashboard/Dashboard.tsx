'use client';

import React, { useState } from 'react';

import { DashboardTabs } from './components/DashboardTabs';
import type { Appointment, Transaction, WalkInForm } from './dashboard.types';

export function Dashboard() {
  const [activeSection, setActiveSection] = useState<'dashboard' | 'payments' | 'reports' | 'settings'>('dashboard');

  const [completedAppointments, setCompletedAppointments] = useState<Appointment[]>([
    { id: 1, time: '9:00 AM', customer: 'Sarah Wilson', service: 'Haircut', staff: 'John', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 2, time: '10:30 AM', customer: 'Mike Chen', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$25', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 3, time: '12:00 PM', customer: 'Emma Davis', service: 'Premium Styling', staff: 'John', totalAmount: '$120', reservationFee: '$30', balance: '$90', paymentStatus: 'partial-payment', status: 'completed' },
  ]);

  const [upcomingAppointments, setUpcomingAppointments] = useState<Appointment[]>([
    { id: 4, time: '2:00 PM', customer: 'Alex Brown', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'upcoming' },
    { id: 5, time: '3:30 PM', customer: 'Lisa Garcia', service: 'Color Treatment', staff: 'John', totalAmount: '$150', reservationFee: '$50', balance: '$100', paymentStatus: 'partial-payment', status: 'upcoming' },
    { id: 6, time: '4:30 PM', customer: 'David Park', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$0', balance: '$25', paymentStatus: 'no-payment', status: 'upcoming' },
  ]);

  const [cancelledAppointments, setCancelledAppointments] = useState<Appointment[]>([
    { id: 7, time: '11:00 AM', customer: 'Tom Wilson', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', issue: 'No Show', reason: 'Customer didn\'t arrive', status: 'no-show' },
    { id: 8, time: '1:00 PM', customer: 'Jenny Lee', service: 'Styling', staff: 'John', totalAmount: '$65', reservationFee: '$20', balance: '$45', paymentStatus: 'partial-payment', issue: 'Cancelled', reason: 'Sick - rescheduled', status: 'cancelled' },
  ]);

  const [transactions, setTransactions] = useState<Transaction[]>([
    { id: 1234, title: 'Payment #1234', customer: 'John Doe - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'payment' },
    { id: 1235, title: 'Payment #1235', customer: 'Jane Smith - Styling', amount: 65, status: 'Completed', method: 'transfer/pos', type: 'payment' },
    { id: 1236, title: 'Payment #1236', customer: 'Cash Customer - Beard Trim', amount: 20, status: 'Completed', method: 'cash', type: 'payment' },
    { id: 1237, title: 'Refund #1237', customer: 'Mike Chen - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1200 },
    { id: 1238, title: 'Refund #1238', customer: 'Sarah Wilson - Styling', amount: 65, status: 'Pending', method: 'transfer/pos', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1201 },
    { id: 1239, title: 'Refund #1239', customer: 'Alex Brown - Beard Trim', amount: 25, status: 'Failed', method: 'cash', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1202 },
  ]);

  const [showWalkInModal, setShowWalkInModal] = useState(false);
  const [walkInForm, setWalkInForm] = useState<WalkInForm>({
    customer: '',
    service: '',
    staff: '',
    time: '',
    totalPrice: '',
    reservationFee: '',
    status: 'completed',
    method: 'cash',
  });

  const markAsNoShow = (appointmentId: number) => {
    const appointment = upcomingAppointments.find(apt => apt.id === appointmentId);
    if (appointment) {
      const updatedUpcoming = upcomingAppointments.filter(apt => apt.id !== appointmentId);
      setUpcomingAppointments(updatedUpcoming);
      const noShowAppointment: Appointment = {
        id: appointment.id,
        time: appointment.time,
        customer: appointment.customer,
        service: appointment.service,
        staff: appointment.staff,
        totalAmount: appointment.totalAmount,
        reservationFee: appointment.reservationFee,
        balance: appointment.balance,
        paymentStatus: appointment.paymentStatus,
        issue: 'No Show',
        reason: 'Customer didn\'t arrive',
        status: 'no-show',
      };
      setCancelledAppointments(prev => [...prev, noShowAppointment]);
    }
  };

  const revertNoShow = (appointmentId: number) => {
    const appointment = cancelledAppointments.find(apt => apt.id === appointmentId);
    if (appointment && appointment.status === 'no-show') {
      const updatedCancelled = cancelledAppointments.filter(apt => apt.id !== appointmentId);
      setCancelledAppointments(updatedCancelled);
      const revertedAppointment: Appointment = {
        id: appointment.id,
        time: appointment.time,
        customer: appointment.customer,
        service: appointment.service,
        staff: appointment.staff,
        totalAmount: appointment.totalAmount,
        reservationFee: appointment.reservationFee,
        balance: appointment.balance,
        paymentStatus: appointment.paymentStatus,
        status: 'upcoming',
      };
      setUpcomingAppointments(prev => [...prev, revertedAppointment]);
    }
  };

  const collectBalance = (appointmentId: number) => {
    console.log('Collecting balance for appointment:', appointmentId);
  };

  const openWalkInModal = () => {
    setWalkInForm({ customer: '', service: '', staff: '', time: '', totalPrice: '', reservationFee: '', status: 'completed', method: 'cash' });
    setShowWalkInModal(true);
  };

  const setWalkIn = (field: keyof WalkInForm, value: string) => {
    setWalkInForm(prev => ({ ...prev, [field]: value }));
  };

  const saveWalkIn = () => {
    const id = Date.now();
    const totalAmountNum = Math.max(0, Number.parseFloat(walkInForm.totalPrice || '0'));
    const reservationFeeNum = Math.max(0, Number.parseFloat(walkInForm.reservationFee || '0'));
    const balanceNum = Math.max(0, totalAmountNum - reservationFeeNum);

    const newAppt: Appointment = {
      id,
      time: walkInForm.time || 'Now',
      customer: walkInForm.customer || 'Walk-in',
      service: walkInForm.service || 'Service',
      staff: walkInForm.staff || '',
      totalAmount: `$${totalAmountNum}`,
      reservationFee: `$${reservationFeeNum}`,
      balance: `$${balanceNum}`,
      paymentStatus: balanceNum === 0 ? 'paid-in-full' : reservationFeeNum > 0 ? 'partial-payment' : 'no-payment',
      status: walkInForm.status,
    };

    if (walkInForm.status === 'completed') {
      setCompletedAppointments(prev => [...prev, newAppt]);
    } else {
      setUpcomingAppointments(prev => [...prev, newAppt]);
    }

    setTransactions(prev => [
      {
        id,
        title: `Payment #${id.toString().slice(-4)}`,
        customer: `${newAppt.customer} - ${newAppt.service}`,
        amount: reservationFeeNum,
        status: 'Completed',
        method: walkInForm.method,
        type: 'payment',
      },
      ...prev,
    ]);

    setShowWalkInModal(false);
  };

  return (
    <div className="isolate min-h-screen bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-card">
        <div className="container mx-auto p-4">
          <div className="flex items-center justify-between">
            <h1 className="text-2xl font-bold text-foreground">Business Dashboard</h1>
            <div className="flex items-center space-x-4">
              <span className="text-sm text-muted-foreground">Welcome back!</span>
              <button className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground">Logout</button>
            </div>
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-6">
        <nav className="mb-8">
          <div className="flex w-fit space-x-1 rounded-lg bg-muted p-1">
            <button onClick={() => setActiveSection('dashboard')} className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${activeSection === 'dashboard' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>Dashboard</button>
            <button onClick={() => setActiveSection('payments')} className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${activeSection === 'payments' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>Payments</button>
            <button onClick={() => setActiveSection('reports')} className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${activeSection === 'reports' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>Reports</button>
            <button onClick={() => setActiveSection('settings')} className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${activeSection === 'settings' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>Settings</button>
          </div>
        </nav>

        <DashboardTabs
          activeSection={activeSection}
          completedAppointments={completedAppointments}
          upcomingAppointments={upcomingAppointments}
          cancelledAppointments={cancelledAppointments}
          transactions={transactions}
          onMarkAsNoShow={markAsNoShow}
          onRevertNoShow={revertNoShow}
          onCollectBalance={collectBalance}
          onOpenWalkInModal={openWalkInModal}
          showWalkInModal={showWalkInModal}
          walkInForm={walkInForm}
          onCloseWalkInModal={() => setShowWalkInModal(false)}
          onSaveWalkIn={saveWalkIn}
          onSetWalkIn={setWalkIn}
        />
      </div>

      <footer className="mt-12 border-t border-border bg-card">
        <div className="container mx-auto px-4 py-8">
          <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Business Dashboard</h4>
              <p className="mb-2 text-sm text-muted-foreground">Manage your appointments, payments, and business operations in one place.</p>
              <p className="text-xs text-muted-foreground">© 2024 Your Business Name. All rights reserved.</p>
            </div>
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Support</h4>
              <div className="space-y-2">
                <a href="mailto:support@dialogcart.com" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">support@dialogcart.com</a>
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Help Center</a>
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Documentation</a>
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">FAQ</a>
              </div>
            </div>
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Legal & System</h4>
              <div className="space-y-2">
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Privacy Policy</a>
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Terms of Service</a>
                <a href="#" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">Cookie Policy</a>
                <div className="mt-3 text-xs text-muted-foreground">
                  <p>Version 1.2.3</p>
                  <p>
                    Last updated:
                    {new Date().toISOString().split('T')[0]}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
